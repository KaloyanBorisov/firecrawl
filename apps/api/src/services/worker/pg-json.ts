// Postgres jsonb rejects \u0000 and unpaired surrogates, both of which can be
// in scraped content. Left in, the UPDATE that finishes a job throws and takes
// the worker down, and the job is picked up again after the restart.

const UNPAIRED_SURROGATE = /\p{Surrogate}/gu;
const REJECTED_ESCAPE = /\\u(?:0000|d[89a-f])/i;

export function stripNul(value: string): string {
  return value.replaceAll("\u0000", "");
}

function cleanString(value: string): string {
  return stripNul(value).replaceAll(UNPAIRED_SURROGATE, "\uFFFD");
}

/** Serializes a value for a jsonb parameter; null and undefined stay SQL NULL. */
export function toPgJson(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const json = JSON.stringify(value);
  // Nearly all values are clean, so only the rest pay for a second pass.
  if (!REJECTED_ESCAPE.test(json)) {
    return json;
  }
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === "string") {
      return cleanString(item);
    }
    if (item !== null && typeof item === "object" && !Array.isArray(item)) {
      return Object.fromEntries(
        Object.entries(item).map(([key, child]) => [cleanString(key), child]),
      );
    }
    return item;
  });
}
