---------------------------- MODULE RunHandoff ----------------------------
\* How the bridge hands Pi's tool results to a parked Cursor Run, and when it
\* may start another Run instead. One step is one outside event and all the
\* promise callbacks that it triggers before the next outside event.
EXTENDS Naturals, FiniteSets

CONSTANTS
  MaxRuns, MaxBatches, MaxAsks,
  MaxEvents,     \* user aborts, clears and compaction events
  MaxRollovers,
  Slots,         \* Pi requests that can be in flight together
  Break          \* "none", or the guard that a self-test removes

VARIABLES
  chain,         \* park-loop.ts: the Run that `chain` refers to, 0 before the first
  run,           \* cursor-run.ts, bridge.ts and agent-owner.ts: every Run ever opened
  slot,          \* provider.ts respond(): each Pi request in flight
  ckpt,          \* park-loop.ts: checkpoint
  compacting,    \* beforeCompact() waiting for the old Run to stop
  retry,         \* the failed request that Pi can repeat by itself
  batches,       \* tool batches handed to Pi
  runs, asks, events,
  badStarts,     \* who started a Run that should not have started
  last           \* the latest event, for replay on the real code

state == <<chain, run, slot, ckpt, compacting, retry, batches, runs, asks, events, badStarts>>
vars == <<state, last>>

Runs == 1..MaxRuns
Batches == 1..MaxBatches
Kinds == {"user", "queued", "results", "steer", "tools"}
\* "queued": a follow-up that Pi sends without announcing a prompt
\* "tools": results, then a tool update

NoRun == [phase |-> "unused", why |-> "none", sdk |-> "none",
  aborted |-> FALSE, failed |-> FALSE, signalAborted |-> FALSE,
  resumed |-> FALSE, recovery |-> FALSE, rollovers |-> 0,
  batch |-> 0, due |-> FALSE, claimed |-> FALSE, settled |-> FALSE,
  unsure |-> FALSE,    \* CursorRun.unstopped
  accepted |-> FALSE]  \* a new prompt came after this Run closed unstopped
Idle == [st |-> "idle", ticket |-> "none", kind |-> "none", b |-> 0, old |-> 0, run |-> 0,
  auto |-> FALSE, stale |-> FALSE, cleared |-> FALSE, aborted |-> FALSE, confirmed |-> TRUE, retryable |-> FALSE]
NoCkpt == [run |-> 0, b |-> 0, ready |-> FALSE]
NotCompacting == [run |-> 0, b |-> 0, stale |-> FALSE]
NoRetry == [kind |-> "none", b |-> 0, old |-> 0]
NoBatch == [run |-> 0, delivered |-> 0, restarted |-> 0]

Init ==
  /\ chain = 0 /\ run = [r \in Runs |-> NoRun] /\ slot = [s \in Slots |-> Idle]
  /\ ckpt = NoCkpt /\ compacting = NotCompacting /\ retry = NoRetry
  /\ batches = [b \in Batches |-> NoBatch]
  /\ runs = 0 /\ asks = 0 /\ events = 0 /\ badStarts = {}
  /\ last = <<"Init">>

Closed(rs, r) == r = 0 \/ rs[r].phase = "closed"
Live == ~Closed(run, chain)
Handed == Cardinality({b \in Batches : batches[b].run # 0})

\* CursorRun.stop(): invalidate at once; the caller then waits for `final`.
Stop(rs, r) ==
  IF Closed(rs, r) THEN rs
  ELSE [rs EXCEPT ![r].aborted = TRUE,
                  ![r].why = IF rs[r].phase = "cleaning" THEN @ ELSE "stop",
                  ![r].phase = "cleaning"]

\* `epoch++` in park-loop.ts makes every earlier generation stale.
Stale(slots) ==
  IF Break = "epoch" THEN slots
  ELSE [s \in Slots |-> IF slots[s].st \in {"hook", "replacing", "ready"}
                        THEN [slots[s] EXCEPT !.stale = TRUE] ELSE slots[s]]
\* What a session event means for a waiting request, whatever the code does.
Cleared(slots) ==
  [s \in Slots |-> IF slots[s].st \in {"hook", "replacing", "ready"}
                   THEN [slots[s] EXCEPT !.cleared = TRUE] ELSE slots[s]]
StaleCompaction == [compacting EXCEPT !.stale = compacting.run # 0]

\* The reply ends with an error, once Run r has finished its cleanup.
Reject(slots, s, r, rs, retryable) ==
  [slots EXCEPT ![s] =
    IF Closed(rs, r) THEN Idle
    ELSE [slots[s] EXCEPT !.st = "failing", !.old = r, !.retryable = retryable]]
RetryOf(s, old) == [kind |-> slot[s].kind, b |-> slot[s].b, old |-> old]

\* No other event can come between a settled promise and its callbacks.
\* A Run that starts outside the loop, which only a self-test allows, ends the path.
Quiet == \A s \in Slots : slot[s].st \notin {"ready", "outside"}

(***************************************************************************)
(* prepare() in park-loop.ts, called synchronously by openTurn()           *)
(***************************************************************************)
Lost == /\ chain # 0 /\ run[chain].failed /\ run[chain].batch # 0
        /\ ~run[chain].claimed /\ ~run[chain].settled
Matches(b) ==
  /\ ~run[chain].failed /\ ~run[chain].aborted
  /\ Break = "claim" \/ ~run[chain].claimed
  /\ run[chain].batch # 0 /\ run[chain].batch = b
RolloverDue == run[chain].batch # 0 /\ run[chain].due /\ run[chain].rollovers < MaxRollovers

\* No tool results come with the instruction.
Alone(kind) == kind \in {"user", "queued"}
\* No instruction from the user follows the results.
Unprompted(kind) == kind = "results" \/ (kind = "tools" /\ Break # "tools")

\* The last Run closed without a confirmed stop, even if the SDK has ended it.
Unstopped == /\ chain # 0 /\ ~Live /\ run[chain].unsure
             /\ ~run[chain].accepted /\ Break # "unstopped"

\* Requests that get the recorded reason of a lost Run. Others leave it.
Reports(kind) == \/ Unprompted(kind)
                 \/ kind \in {"steer", "tools"} /\ (Live \/ Unstopped)

\* Until the user sends a new prompt, nothing starts beside such a Run.
TicketFor(kind, b, auto) ==
  IF Lost /\ Reports(kind) THEN "none"
  ELSE IF Live THEN
    IF Alone(kind) \/ ~Matches(b) THEN "none"
    ELSE IF kind # "results" \/ RolloverDue THEN "restart" ELSE "continue"
  ELSE IF Unstopped /\ (kind # "user" \/ auto) THEN "none"
  ELSE IF ckpt.ready THEN
    IF ~Alone(kind) /\ ckpt.b = b /\ ~run[ckpt.run].signalAborted THEN "compact" ELSE "none"
  ELSE IF Unprompted(kind) THEN "none"
  ELSE IF kind = "tools" THEN "outside"  \* only without the "tools" guard
  ELSE "new"

Reserve(s, kind, b, auto, old) ==
  LET ticket == TicketFor(kind, b, auto)
      announced == kind = "user" /\ ~auto /\ ~Live  \* beginPrompt()
      prompted == announced /\ Unstopped
      takes == Lost /\ (Reports(kind) \/ announced)
      settled == [run EXCEPT ![IF chain = 0 THEN 1 ELSE chain] =
                   [@ EXCEPT !.settled = @ \/ takes, !.accepted = @ \/ prompted]]
      asked == [Idle EXCEPT !.st = "hook", !.ticket = ticket, !.kind = kind,
                            !.b = b, !.auto = auto, !.old = old]
  IN /\ ckpt' = NoCkpt
     /\ IF ticket = "none" THEN  \* respond() calls clearRequest()
          LET cleared == IF chain = 0 THEN settled
                         ELSE Stop([settled EXCEPT ![chain].settled = @ \/ ~Lost], chain)
          IN /\ run' = cleared
             /\ slot' = Reject([Stale(slot) EXCEPT ![s] = asked], s, chain, cleared, FALSE)
             /\ compacting' = StaleCompaction
        ELSE
          /\ run' = IF ticket \in {"continue", "restart"}
                    THEN [settled EXCEPT ![chain].claimed = TRUE] ELSE settled
          /\ slot' = [slot EXCEPT ![s] = [asked EXCEPT !.old =
               CASE ticket \in {"continue", "restart"} -> chain
                 [] ticket = "compact" -> ckpt.run
                 [] OTHER -> old]]
          /\ UNCHANGED compacting

\* Bound: only reserve a start when MaxRuns still has room for it.
Fits(kind, b, auto) ==
  \/ TicketFor(kind, b, auto) \in {"none", "continue", "outside"}
  \/ runs + Cardinality({s \in Slots : slot[s].st \in {"hook", "replacing"}
                                       /\ slot[s].ticket \notin {"continue", "outside"}}) < MaxRuns

Ask(s, kind, b) ==
  /\ Quiet /\ slot[s].st = "idle" /\ \A t \in Slots : t < s => slot[t].st # "idle"
  /\ asks < MaxAsks /\ Fits(kind, b, FALSE)
  /\ IF Alone(kind) THEN b = 0 ELSE b \in Batches /\ batches[b].run # 0
  /\ Reserve(s, kind, b, FALSE, CASE kind = "user" -> 0
                                  [] kind = "queued" -> chain
                                  [] OTHER -> batches[b].run)
  /\ asks' = asks + 1 /\ retry' = NoRetry
  /\ UNCHANGED <<chain, batches, runs, events, badStarts>>
  /\ last' = <<"Ask", s, kind, b>>

\* Pi repeats a failed request with the same messages.
Retry(s) ==
  /\ Quiet /\ slot[s].st = "idle" /\ \A t \in Slots : t < s => slot[t].st # "idle"
  /\ asks < MaxAsks /\ retry.kind # "none" /\ Fits(retry.kind, retry.b, TRUE)
  /\ Reserve(s, retry.kind, retry.b, TRUE, retry.old)
  /\ asks' = asks + 1 /\ retry' = NoRetry
  /\ UNCHANGED <<chain, batches, runs, events, badStarts>>
  /\ last' = <<"Retry", s, retry.kind, retry.b>>

(***************************************************************************)
(* ticket.run() in park-loop.ts, after Pi's onPayload hook                 *)
(***************************************************************************)
HookPasses(s) ==
  LET t == slot[s]
      r == t.old
      usable == ~run[r].failed /\ ~run[r].aborted /\ ~Closed(run, r)
      stopped == Stop(run, r)
  IN /\ Quiet /\ t.st = "hook"
     /\ CASE t.ticket = "continue" /\ usable /\ (Break = "claim" \/ run[r].batch # 0) ->
               /\ run' = [run EXCEPT ![r].batch = 0, ![r].phase = "working",
                                     ![r].resumed = TRUE]
               /\ batches' = [batches EXCEPT ![t.b].delivered = @ + 1]
               /\ slot' = [slot EXCEPT ![s].st = "running", ![s].run = r]
          [] t.ticket = "restart" /\ usable ->
               /\ run' = stopped /\ slot' = [slot EXCEPT ![s].st = "replacing"]
               /\ UNCHANGED batches
          [] t.ticket \in {"continue", "restart"} /\ ~(usable /\
               (t.ticket = "restart" \/ Break = "claim" \/ run[r].batch # 0)) ->
               /\ run' = stopped /\ slot' = Reject(slot, s, r, stopped, FALSE)
               /\ UNCHANGED batches
          [] t.ticket \in {"new", "compact"} ->
               /\ slot' = [slot EXCEPT ![s].st = "ready"] /\ UNCHANGED <<run, batches>>
          [] t.ticket = "outside" ->
               /\ slot' = [slot EXCEPT ![s].st = "outside"] /\ UNCHANGED <<run, batches>>
     /\ badStarts' = IF t.ticket = "outside" THEN badStarts \cup {"results without a Run"} ELSE badStarts
     /\ UNCHANGED <<chain, ckpt, compacting, retry, runs, asks, events>>
     /\ last' = <<"HookPasses", s>>

Owned(s) == IF slot[s].ticket \in {"continue", "restart"} THEN slot[s].old ELSE 0

\* clear() in park-loop.ts
Clear(slots) ==
  /\ run' = IF chain = 0 THEN run ELSE Stop([run EXCEPT ![chain].settled = TRUE], chain)
  /\ slot' = slots /\ compacting' = StaleCompaction /\ ckpt' = NoCkpt

\* respond() stops the ticket or, without one, calls clearRequest().
HookRejects(s, aborted, retryable) ==
  LET outside == slot[s].ticket = "outside"
      r == IF outside THEN chain ELSE Owned(s)
      stopped == Stop(run, r)
      waiting == [(IF outside THEN Cleared(Stale(slot)) ELSE slot) EXCEPT ![s].aborted = aborted]
      rejected == Reject(waiting, s, r, stopped, retryable)
  IN /\ IF outside THEN Clear(rejected)
        ELSE run' = stopped /\ slot' = rejected /\ UNCHANGED <<ckpt, compacting>>
     /\ retry' = IF retryable /\ Closed(stopped, r) THEN RetryOf(s, slot[s].old) ELSE retry

\* A hook timeout has a text that Pi retries by itself.
HookFails(s) ==
  /\ Quiet /\ slot[s].st = "hook" /\ events < MaxEvents
  /\ HookRejects(s, FALSE, TRUE)
  /\ events' = events + 1
  /\ UNCHANGED <<chain, batches, runs, asks, badStarts>>
  /\ last' = <<"HookFails", s>>

\* newChain().run after the old Run, if any, has closed.
Starter(t) == CASE t.ticket = "restart" -> "replacement"
                [] t.ticket = "compact" -> "compaction"
                \* The user has already sent a new prompt while the old Run may still work.
                [] t.kind \in {"steer", "queued"} /\ run[t.old].accepted -> "earlier results"
                [] t.auto -> "retry"
                [] t.kind = "steer" -> "steer after loss"
                [] t.kind = "queued" -> "queued follow-up"
                [] OTHER -> "new instruction"
Launch(s) ==
  LET t == slot[s]
      n == runs + 1
      replaces == t.ticket \in {"restart", "compact"}
      refused == Live \/ t.stale \/ t.aborted \/ (replaces /\ run[t.old].signalAborted)
      unconfirmed == ~t.confirmed /\ Break # "confirm"
  IN /\ t.st = "ready"
     /\ IF refused \/ unconfirmed THEN
          /\ slot' = [(IF refused THEN slot ELSE Stale(slot)) EXCEPT ![s] = Idle]
          /\ compacting' = IF refused THEN compacting ELSE StaleCompaction
          /\ UNCHANGED <<chain, run, batches, runs, badStarts>>
        ELSE
          /\ slot' = [Stale(slot) EXCEPT ![s] = [t EXCEPT !.st = "running", !.run = n]]
          /\ compacting' = StaleCompaction
          /\ chain' = n /\ runs' = n
          /\ run' = [run EXCEPT ![n] = [NoRun EXCEPT !.phase = "working", !.sdk = "running",
               !.recovery = replaces,
               !.rollovers = IF t.ticket = "new" THEN 0
                             ELSE run[t.old].rollovers + (IF t.kind = "results" /\ t.ticket = "restart" THEN 1 ELSE 0)]]
          /\ batches' = IF replaces THEN [batches EXCEPT ![t.b].restarted = @ + 1] ELSE batches
          /\ badStarts' = badStarts \cup (IF t.cleared THEN {"cleared request"} ELSE {}) \cup
                         IF /\ t.old # 0 /\ run[t.old].sdk = "running"
                            /\ t.kind # "user" \/ t.auto
                         THEN {Starter(t)} ELSE {}
     /\ UNCHANGED <<ckpt, retry, asks, events>>
     /\ last' = <<"Launch", s>>

(***************************************************************************)
(* The SDK Run: bridge.ts drive(), failPending(); agent-owner.ts cleanup() *)
(***************************************************************************)
Server(r) == CHOOSE s \in Slots : slot[s].st = "running" /\ slot[s].run = r

RunParks(r, due) ==
  /\ Quiet /\ run[r].phase = "working" /\ Handed < MaxBatches /\ (run[r].due => due)
  /\ LET b == Handed + 1 IN
       /\ run' = [run EXCEPT ![r].phase = "parked", ![r].batch = b, ![r].due = due,
                             ![r].claimed = FALSE]
       /\ batches' = [batches EXCEPT ![b].run = r]
  /\ slot' = [slot EXCEPT ![Server(r)] = Idle]
  /\ UNCHANGED <<chain, ckpt, compacting, retry, runs, asks, events, badStarts>>
  /\ last' = <<"RunParks", r, due>>

RunFinishes(r) ==
  /\ Quiet /\ run[r].phase = "working"
  /\ run' = [run EXCEPT ![r].phase = "closed", ![r].sdk = "stopped"]
  /\ slot' = [slot EXCEPT ![Server(r)] = Idle]
  /\ UNCHANGED <<chain, ckpt, compacting, retry, batches, runs, asks, events, badStarts>>
  /\ last' = <<"RunFinishes", r>>

\* The Run ends by itself, or wait() rejects and the Run may still work.
RunFails(r, sdk) ==
  /\ Quiet /\ run[r].phase \in {"working", "parked"}
  /\ run' = [run EXCEPT ![r].phase = "cleaning", ![r].why = "self", ![r].sdk = sdk,
                        ![r].failed = run[r].phase = "parked"]
  /\ UNCHANGED <<chain, slot, ckpt, compacting, retry, batches, runs, asks, events, badStarts>>
  /\ last' = <<"RunFails", r, sdk>>

\* A repeated tool request makes the bridge itself stop the parked Run.
LateCall(r) ==
  /\ Quiet /\ run[r].phase = "parked"
  /\ run' = [run EXCEPT ![r].phase = "cleaning", ![r].why = "late", ![r].aborted = TRUE,
                        ![r].failed = TRUE]
  /\ UNCHANGED <<chain, slot, ckpt, compacting, retry, batches, runs, asks, events, badStarts>>
  /\ last' = <<"LateCall", r>>

CleanupEnds(r, outcome) ==
  LET sdk == IF outcome = "unconfirmed" THEN run[r].sdk ELSE "stopped"
      confirmed == run[r].why = "stop" /\ outcome = "confirmed"
      \* cleanup() does not cancel a Run that ended by itself while it wrote a reply.
      cancels == ~(run[r].why = "self" /\ run[r].sdk = "stopped" /\ ~run[r].failed)
      repeatable(s) ==
        /\ ~slot[s].aborted
        /\ \/ slot[s].st = "failing" /\ slot[s].old = r /\ slot[s].retryable
           \/ /\ slot[s].st = "running" /\ slot[s].run = r
              /\ run[r].why = "self" /\ ~run[r].resumed /\ ~run[r].recovery /\ sdk = "stopped"
      repeated == {s \in Slots : repeatable(s)}
  IN /\ Quiet /\ run[r].phase = "cleaning"
     /\ run' = [run EXCEPT ![r].phase = "closed", ![r].sdk = sdk, ![r].why = "none",
                           ![r].unsure = cancels /\ outcome = "unconfirmed"]
     /\ slot' = [s \in Slots |->
          IF slot[s].st = "replacing" /\ slot[s].old = r
          THEN [slot[s] EXCEPT !.st = "ready", !.confirmed = confirmed]
          ELSE IF \/ slot[s].st = "failing" /\ slot[s].old = r
                  \/ slot[s].st = "running" /\ slot[s].run = r
          THEN Idle ELSE slot[s]]
     /\ retry' = IF repeated = {} THEN retry
                 ELSE LET s == CHOOSE s \in repeated : TRUE
                      IN RetryOf(s, r)
     /\ IF compacting.run = r
        THEN /\ compacting' = NotCompacting
             /\ ckpt' = IF confirmed /\ ~compacting.stale /\ compacting.b # 0
                        THEN [run |-> r, b |-> compacting.b, ready |-> FALSE] ELSE ckpt
        ELSE UNCHANGED <<compacting, ckpt>>
     /\ UNCHANGED <<chain, batches, runs, asks, events, badStarts>>
     /\ last' = <<"CleanupEnds", r, outcome>>

(***************************************************************************)
(* The user, and the Pi events wired in index.ts                           *)
(***************************************************************************)
Event == Quiet /\ events < MaxEvents /\ events' = events + 1

AbortRequest(s) ==
  LET t == slot[s] IN
  /\ Event /\ t.st \in {"hook", "replacing", "running", "failing"} /\ ~t.aborted
  /\ IF t.st = "hook" THEN HookRejects(s, TRUE, FALSE)
     ELSE /\ run' = IF t.st = "running"
                    THEN [Stop(run, t.run) EXCEPT ![t.run].signalAborted = TRUE] ELSE run
          /\ slot' = [slot EXCEPT ![s].aborted = TRUE]
          /\ UNCHANGED <<ckpt, compacting, retry>>
  /\ UNCHANGED <<chain, batches, runs, asks, badStarts>>
  /\ last' = <<"AbortRequest", s>>

\* The user aborts while Pi executes the batch that Run r asked for.
AbortTools(r) ==
  /\ Event /\ ~run[r].signalAborted
  /\ run[r].phase = "parked" \/ ckpt.run = r \/
     \E s \in Slots : slot[s].st = "replacing" /\ slot[s].old = r
  /\ run' = [Stop(run, r) EXCEPT ![r].signalAborted = TRUE]
  /\ UNCHANGED <<chain, slot, ckpt, compacting, retry, batches, runs, asks, badStarts>>
  /\ last' = <<"AbortTools", r>>

SessionEvent ==
  /\ Event /\ (chain # 0 \/ \E s \in Slots : slot[s].st # "idle") /\ Clear(Cleared(Stale(slot)))
  /\ UNCHANGED <<chain, retry, batches, runs, asks, badStarts>>
  /\ last' = <<"SessionEvent">>

CompactionStarts ==
  /\ Event /\ compacting.run = 0 /\ chain # 0
  /\ IF ~Live THEN Clear(Cleared(Stale(slot)))
     ELSE LET r == chain
              resumable == run[r].batch # 0 /\ ~run[r].claimed /\ ~run[r].failed /\ ~run[r].aborted
          IN /\ run' = Stop([run EXCEPT ![r].settled = TRUE], r)
             /\ slot' = Cleared(Stale(slot)) /\ ckpt' = NoCkpt
             /\ compacting' = [run |-> r, b |-> IF resumable THEN run[r].batch ELSE 0, stale |-> FALSE]
  /\ UNCHANGED <<chain, retry, batches, runs, asks, badStarts>>
  /\ last' = <<"CompactionStarts">>

CompactionEnds ==
  /\ Event /\ chain # 0
  /\ IF Live \/ ckpt.run = 0 \/ ckpt.ready THEN Clear(Cleared(Stale(slot)))
     ELSE ckpt' = [ckpt EXCEPT !.ready = TRUE] /\ UNCHANGED <<run, slot, compacting>>
  /\ UNCHANGED <<chain, retry, batches, runs, asks, badStarts>>
  /\ last' = <<"CompactionEnds">>

Next ==
  \/ \E s \in Slots, kind \in Kinds, b \in Batches \cup {0} : Ask(s, kind, b)
  \/ \E s \in Slots : Retry(s) \/ HookPasses(s) \/ HookFails(s) \/ Launch(s) \/ AbortRequest(s)
  \/ \E r \in Runs, due \in BOOLEAN : RunParks(r, due)
  \/ \E r \in Runs, sdk \in {"running", "stopped"} : RunFails(r, sdk)
  \/ \E r \in Runs, outcome \in {"confirmed", "unconfirmed", "disposal failed"} : CleanupEnds(r, outcome)
  \/ \E r \in Runs : RunFinishes(r) \/ LateCall(r) \/ AbortTools(r)
  \/ SessionEvent \/ CompactionStarts \/ CompactionEnds

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* The promises                                                            *)
(***************************************************************************)
\* The results of one tool batch continue the work in one place only.
ResultsUsedOnce ==
  \A b \in Batches : batches[b].delivered + batches[b].restarted <= 1
\* The bridge never has two Runs open for one conversation.
OneOpenRun == Cardinality({r \in Runs : run[r].phase \in {"working", "parked", "cleaning"}}) <= 1
\* Whatever is open can still be stopped by the next request or session event.
OpenRunIsReachable == \A r \in Runs : run[r].phase \in {"working", "parked", "cleaning"} => r = chain
\* A request never waits for something that has already ended.
NoStuckRequest ==
  \A s \in Slots :
    /\ slot[s].st \in {"failing", "replacing"} => run[slot[s].old].phase = "cleaning"
    /\ slot[s].st = "running" => run[slot[s].run].phase \in {"working", "cleaning"}
\* Rollover, steering, a tool update or compaction replaces only a stopped Run.
ReplacementWaitsForStop == badStarts \cap {"replacement", "compaction"} = {}
\* A request that waits while the session changes never starts a Run afterwards.
ClearedRequestNeverStarts == "cleared request" \notin badStarts
\* Pi's automatic retry never runs beside the attempt it repeats.
RetryWaitsForStop == "retry" \notin badStarts
\* Steering with the results of the last Run also waits for the stop after its cleanup.
SteeringAfterLossWaitsForStop == "steer after loss" \notin badStarts
\* A follow-up that Pi had queued also waits for the stop of the last Run.
QueuedWaitsForStop == "queued follow-up" \notin badStarts
\* Without an instruction from the user, tool results whose Run is gone start nothing.
LostResultsStartNothing == "results without a Run" \notin badStarts
=============================================================================
