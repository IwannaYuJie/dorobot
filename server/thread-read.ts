let pass: Map<symbol, WeakMap<object, unknown>> | undefined;

/** Only for synchronous read-only enumeration. Access checks still run on every candidate. */
export function withThreadRead<T>(read: () => T): T {
  const outer = pass;
  pass = new Map();
  try { return read(); }
  finally { pass = outer; }
}

export function threadIndex<Source extends object, Value>(build: (source: Source) => Value) {
  const key = Symbol();
  return (source: Source): Value | undefined => {
    if (!pass) return undefined;
    let values = pass.get(key);
    if (!values) { values = new WeakMap(); pass.set(key, values); }
    if (!values.has(source)) values.set(source, build(source));
    return values.get(source) as Value;
  };
}
