/** Serialized HTTP fixture payloads, including deliberately invalid domain shapes. */
export type JsonWire = string | number | boolean | null | readonly JsonWire[] | JsonObject;

export interface JsonObject {
  /** JSON.stringify omits undefined object properties; fixtures use this to test missing fields. */
  readonly [key: string]: JsonWire | undefined;
}
