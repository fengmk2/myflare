// Workerd accepts configuration keys beyond those that Myflare interprets.
// Keep the unrecognized values intact when reading and extending JSON(C).
export type JsonValue = null | boolean | number | string | JsonObject | Array<JsonValue> | undefined;
export interface JsonObject {
  [key: string]: JsonValue;
}

export function isRecord(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
