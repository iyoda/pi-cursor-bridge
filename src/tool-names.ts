const SDK_TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;

// Prefer Pi's own names so the model can call read/bash without an alias map.
// Fall back only when a name is empty, duplicated, or unsafe as an MCP key.
export function sdkToolNames(tools: readonly { name: string }[]): string[] {
  let reserved: Set<string> | undefined;
  const used = new Set<string>();
  let next = 0;
  return tools.map(({ name }) => {
    if (SDK_TOOL_NAME.test(name) && !used.has(name)) {
      used.add(name);
      return name;
    }
    // A later tool may already own this alias.
    reserved ??= new Set(tools.map((tool) => tool.name));
    while (reserved.has(`pi_tool_${next}`)) next++;
    return `pi_tool_${next++}`;
  });
}

export function sdkToolAliasNote(tools: readonly { name: string }[]): string {
  // Keep arbitrary Pi names in JSON, never in the harness instructions.
  const aliases = sdkToolNames(tools).flatMap((sdk, index) =>
    sdk === tools[index]!.name ? [] : [`${sdk}=tools[${index}].name`],
  );
  return aliases.length ? ` SDK tool aliases: ${aliases.join(", ")}.` : "";
}
