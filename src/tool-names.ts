const SDK_TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;

export function sdkToolNames(tools: readonly { name: string }[]): string[] {
  let reserved: Set<string> | undefined;
  const used = new Set<string>();
  let next = 0;
  return tools.map(({ name }) => {
    if (SDK_TOOL_NAME.test(name) && !used.has(name)) {
      used.add(name);
      return name;
    }
    reserved ??= new Set(tools.map((tool) => tool.name));
    while (reserved.has(`pi_tool_${next}`)) next++;
    return `pi_tool_${next++}`;
  });
}

export function sdkToolAliasNote(tools: readonly { name: string }[]): string {
  const aliases = sdkToolNames(tools).flatMap((sdk, index) =>
    sdk === tools[index]!.name ? [] : [`${sdk}=tools[${index}].name`],
  );
  return aliases.length ? ` SDK tool aliases: ${aliases.join(", ")}.` : "";
}
