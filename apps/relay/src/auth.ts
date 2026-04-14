export type Role = "edit" | "view";

export type TokenTable = Map<string, Role>;

export function parseTokens(raw: string | undefined): TokenTable | null {
  if (raw === undefined || raw.trim() === "") {
    return null;
  }

  const table: TokenTable = new Map();
  for (const entry of raw.split(",")) {
    const separator = entry.lastIndexOf(":");
    const token = entry.slice(0, separator).trim();
    const role = entry.slice(separator + 1).trim();
    if (separator < 1 || token === "" || (role !== "edit" && role !== "view")) {
      throw new Error(`Invalid token entry "${entry}", expected token:edit or token:view`);
    }
    table.set(token, role);
  }
  return table;
}

export function roleFor(tokens: TokenTable | null, token: string | null): Role | null {
  if (tokens === null) {
    return "edit";
  }
  if (token === null) {
    return null;
  }
  return tokens.get(token) ?? null;
}
