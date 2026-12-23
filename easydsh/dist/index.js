/* easydsh | MIT | bundles @deepseek-ai/schemastery & @deepseek-ai/cosmokit (MIT) */

// node_modules/@deepseek-ai/cosmokit/lib/index.js
function isNullable(value) {
  return value === null || value === void 0;
}
function isPlainObject(data) {
  return data && typeof data === "object" && !Array.isArray(data);
}
function filterKeys(object, filter) {
  return Object.fromEntries(Object.entries(object).filter(([key, value]) => filter(key, value)));
}
function mapValues(object, transform) {
  return Object.fromEntries(Object.entries(object).map(([key, value]) => [key, transform(value, key)]));
}
function pick(source, keys, forced) {
  if (!keys) return { ...source };
  const result = {};
  for (const key of keys) if (forced || source[key] !== void 0) result[key] = source[key];
  return result;
}
var write = Symbol.for("cosmokit.volatile.write");
function snapshot(value, ancestors = /* @__PURE__ */ new Set()) {
  if (typeof value === "function") throw new TypeError("volatile config cannot contain functions");
  if (value === null || typeof value !== "object") return value;
  if (ancestors.has(value)) throw new TypeError("volatile config cannot contain cycles");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return Object.freeze(value.map((item) => snapshot(item, ancestors)));
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new TypeError("volatile config objects must be plain objects or arrays");
    return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, snapshot(item, ancestors)])));
  } finally {
    ancestors.delete(value);
  }
}
function createVolatile(value) {
  let current = snapshot(value);
  return Object.freeze({
    get: () => current,
    [write]: (value2) => {
      current = value2;
    }
  });
}
function isVolatile(value) {
  return typeof value === "object" && value !== null && write in value;
}
function is(type, value) {
  if (arguments.length === 1) return (value2) => is(type, value2);
  return type in globalThis && value instanceof globalThis[type] || Object.prototype.toString.call(value).slice(8, -1) === type;
}
function isArrayBufferLike(value) {
  return is("ArrayBuffer", value) || is("SharedArrayBuffer", value);
}
function isArrayBufferSource(value) {
  return isArrayBufferLike(value) || ArrayBuffer.isView(value);
}
var Binary;
(function(Binary2) {
  Binary2.is = isArrayBufferLike;
  Binary2.isSource = isArrayBufferSource;
  function fromSource(source) {
    if (ArrayBuffer.isView(source)) return source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength);
    else return source;
  }
  Binary2.fromSource = fromSource;
  function toBase64(source) {
    source = fromSource(source);
    if (typeof Buffer !== "undefined") return Buffer.from(source).toString("base64");
    let binary = "";
    const bytes = new Uint8Array(source);
    for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
  }
  Binary2.toBase64 = toBase64;
  function fromBase64(source) {
    if (typeof Buffer !== "undefined") return fromSource(Buffer.from(source, "base64"));
    return Uint8Array.from(atob(source), (c) => c.charCodeAt(0));
  }
  Binary2.fromBase64 = fromBase64;
  function toHex(source) {
    source = fromSource(source);
    if (typeof Buffer !== "undefined") return Buffer.from(source).toString("hex");
    return Array.from(new Uint8Array(source), (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  Binary2.toHex = toHex;
  function fromHex(source) {
    if (typeof Buffer !== "undefined") return fromSource(Buffer.from(source, "hex"));
    const hex = source.length % 2 === 0 ? source : source.slice(0, source.length - 1);
    const buffer = [];
    for (let i = 0; i < hex.length; i += 2) buffer.push(parseInt(`${hex[i]}${hex[i + 1]}`, 16));
    return Uint8Array.from(buffer).buffer;
  }
  Binary2.fromHex = fromHex;
})(Binary || (Binary = {}));
var base64ToArrayBuffer = Binary.fromBase64;
var arrayBufferToBase64 = Binary.toBase64;
var hexToArrayBuffer = Binary.fromHex;
var arrayBufferToHex = Binary.toHex;
function clone(source, refs = /* @__PURE__ */ new Map()) {
  if (!source || typeof source !== "object") return source;
  if (is("Date", source)) return new Date(source.valueOf());
  if (is("RegExp", source)) return new RegExp(source.source, source.flags);
  if (isArrayBufferLike(source)) return source.slice(0);
  if (ArrayBuffer.isView(source)) return source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength);
  const cached = refs.get(source);
  if (cached) return cached;
  if (Array.isArray(source)) {
    const result2 = [];
    refs.set(source, result2);
    source.forEach((value, index) => {
      result2[index] = Reflect.apply(clone, null, [value, refs]);
    });
    return result2;
  }
  const result = Object.create(Object.getPrototypeOf(source));
  refs.set(source, result);
  for (const key of Reflect.ownKeys(source)) {
    const descriptor = { ...Reflect.getOwnPropertyDescriptor(source, key) };
    if ("value" in descriptor) descriptor.value = Reflect.apply(clone, null, [descriptor.value, refs]);
    Reflect.defineProperty(result, key, descriptor);
  }
  return result;
}
function deepEqual(a, b, strict) {
  const ancestors = /* @__PURE__ */ new Set();
  function compare(a2, b2) {
    if (a2 === b2) return true;
    if (isVolatile(a2) || isVolatile(b2)) return isVolatile(a2) && isVolatile(b2);
    if (!strict && isNullable(a2) && isNullable(b2)) return true;
    if (typeof a2 !== typeof b2 || typeof a2 !== "object" || !a2 || !b2) return false;
    if (ancestors.has(a2)) return false;
    function check(test, then) {
      return test(a2) ? test(b2) ? then(a2, b2) : false : test(b2) ? false : void 0;
    }
    ancestors.add(a2);
    try {
      return check(Array.isArray, (a3, b3) => {
        if (a3.length !== b3.length) return false;
        for (let index = 0; index < a3.length; index++) if (!compare(a3[index], b3[index])) return false;
        return true;
      }) ?? check(is("Date"), (a3, b3) => a3.valueOf() === b3.valueOf()) ?? check(is("URL"), (a3, b3) => a3.href === b3.href) ?? check(is("RegExp"), (a3, b3) => a3.source === b3.source && a3.flags === b3.flags) ?? check(isArrayBufferLike, (a3, b3) => {
        if (a3.byteLength !== b3.byteLength) return false;
        const viewA = new Uint8Array(a3);
        const viewB = new Uint8Array(b3);
        for (let i = 0; i < viewA.length; i++) if (viewA[i] !== viewB[i]) return false;
        return true;
      }) ?? ((!strict || [a2, b2].every((value) => Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) && Object.keys({
        ...a2,
        ...b2
      }).every((key) => compare(a2[key], b2[key])));
    } finally {
      ancestors.delete(a2);
    }
  }
  return compare(a, b);
}
var Time;
(function(Time2) {
  Time2.millisecond = 1;
  Time2.second = 1e3;
  Time2.minute = Time2.second * 60;
  Time2.hour = Time2.minute * 60;
  Time2.day = Time2.hour * 24;
  Time2.week = Time2.day * 7;
  let timezoneOffset = (/* @__PURE__ */ new Date()).getTimezoneOffset();
  function setTimezoneOffset(offset) {
    timezoneOffset = offset;
  }
  Time2.setTimezoneOffset = setTimezoneOffset;
  function getTimezoneOffset() {
    return timezoneOffset;
  }
  Time2.getTimezoneOffset = getTimezoneOffset;
  function getDateNumber(date2 = /* @__PURE__ */ new Date(), offset) {
    if (typeof date2 === "number") date2 = new Date(date2);
    if (offset === void 0) offset = timezoneOffset;
    return Math.floor((date2.valueOf() / Time2.minute - offset) / 1440);
  }
  Time2.getDateNumber = getDateNumber;
  function fromDateNumber(value, offset) {
    const date2 = new Date(value * Time2.day);
    if (offset === void 0) offset = timezoneOffset;
    return new Date(+date2 + offset * Time2.minute);
  }
  Time2.fromDateNumber = fromDateNumber;
  const numeric = /\d+(?:\.\d+)?/.source;
  const timeRegExp = new RegExp(`^${[
    "w(?:eek(?:s)?)?",
    "d(?:ay(?:s)?)?",
    "h(?:our(?:s)?)?",
    "m(?:in(?:ute)?(?:s)?)?",
    "s(?:ec(?:ond)?(?:s)?)?"
  ].map((unit) => `(${numeric}${unit})?`).join("")}$`);
  function parseTime(source) {
    const capture = timeRegExp.exec(source);
    if (!capture) return 0;
    return (parseFloat(capture[1]) * Time2.week || 0) + (parseFloat(capture[2]) * Time2.day || 0) + (parseFloat(capture[3]) * Time2.hour || 0) + (parseFloat(capture[4]) * Time2.minute || 0) + (parseFloat(capture[5]) * Time2.second || 0);
  }
  Time2.parseTime = parseTime;
  function parseDate(date2) {
    const parsed = parseTime(date2);
    if (parsed) date2 = Date.now() + parsed;
    else if (/^\d{1,2}(:\d{1,2}){1,2}$/.test(date2)) date2 = `${(/* @__PURE__ */ new Date()).toLocaleDateString()}-${date2}`;
    else if (/^\d{1,2}-\d{1,2}-\d{1,2}(:\d{1,2}){1,2}$/.test(date2)) date2 = `${(/* @__PURE__ */ new Date()).getFullYear()}-${date2}`;
    return date2 ? new Date(date2) : /* @__PURE__ */ new Date();
  }
  Time2.parseDate = parseDate;
  function format(ms) {
    const abs = Math.abs(ms);
    if (abs >= Time2.day - Time2.hour / 2) return Math.round(ms / Time2.day) + "d";
    else if (abs >= Time2.hour - Time2.minute / 2) return Math.round(ms / Time2.hour) + "h";
    else if (abs >= Time2.minute - Time2.second / 2) return Math.round(ms / Time2.minute) + "m";
    else if (abs >= Time2.second) return Math.round(ms / Time2.second) + "s";
    return ms + "ms";
  }
  Time2.format = format;
  function toDigits(source, length = 2) {
    return source.toString().padStart(length, "0");
  }
  Time2.toDigits = toDigits;
  function template(template2, time = /* @__PURE__ */ new Date()) {
    return template2.replace("yyyy", time.getFullYear().toString()).replace("yy", time.getFullYear().toString().slice(2)).replace("MM", toDigits(time.getMonth() + 1)).replace("dd", toDigits(time.getDate())).replace("hh", toDigits(time.getHours())).replace("mm", toDigits(time.getMinutes())).replace("ss", toDigits(time.getSeconds())).replace("SSS", toDigits(time.getMilliseconds(), 3));
  }
  Time2.template = template;
})(Time || (Time = {}));

// node_modules/@deepseek-ai/schemastery/lib/index.mjs
var kSchema = Symbol.for("schemastery");
var kValidationError = Symbol.for("ValidationError");
globalThis.__schemastery_index__ ??= 0;
globalThis.__schemastery_refs__ = void 0;
var ValidationError = class extends TypeError {
  options;
  name = "ValidationError";
  constructor(message, options) {
    let prefix = "$";
    for (const segment of options.path || []) if (typeof segment === "string") prefix += "." + segment;
    else if (typeof segment === "number") prefix += "[" + segment + "]";
    else if (typeof segment === "symbol") prefix += `[Symbol(${segment.toString()})]`;
    if (prefix.startsWith(".")) prefix = prefix.slice(1);
    super((prefix === "$" ? "" : `${prefix} `) + message);
    this.options = options;
  }
  static is(error) {
    return !!error?.[kValidationError];
  }
};
Object.defineProperty(ValidationError.prototype, kValidationError, { value: true });
var Schema = function(options) {
  const schema = function(data, options2 = {}) {
    return Schema.resolve(data, schema, options2)[0];
  };
  if (options.refs) {
    const refs = mapValues(options.refs, (options2) => new Schema(options2));
    const getRef = (uid) => refs[uid];
    for (const key in refs) {
      const options2 = refs[key];
      options2.sKey = getRef(options2.sKey);
      options2.inner = getRef(options2.inner);
      options2.list = options2.list && options2.list.map(getRef);
      options2.dict = options2.dict && mapValues(options2.dict, getRef);
    }
    return refs[options.uid];
  }
  Object.assign(schema, options);
  if (typeof schema.callback === "string") try {
    schema.callback = new Function("return " + schema.callback)();
  } catch {
  }
  Object.defineProperty(schema, "uid", { value: globalThis.__schemastery_index__++ });
  Object.setPrototypeOf(schema, Schema.prototype);
  schema.meta ||= {};
  schema.toString = schema.toString.bind(schema);
  return schema;
};
Schema.prototype = Object.create(Function.prototype);
Schema.prototype[kSchema] = true;
Object.defineProperty(Schema.prototype, "~standard", { get() {
  return {
    version: 1,
    vendor: "schemastery",
    validate: (value) => {
      try {
        return { value: Schema.resolve(value, this, {})[0] };
      } catch (error) {
        if (ValidationError.is(error)) return { issues: [{
          message: error.message,
          path: error.options.path
        }] };
        throw error;
      }
    }
  };
} });
Schema.ValidationError = ValidationError;
Schema.prototype.toJSON = function toJSON() {
  if (globalThis.__schemastery_refs__) {
    globalThis.__schemastery_refs__[this.uid] ??= JSON.parse(JSON.stringify({ ...this }));
    return this.uid;
  }
  globalThis.__schemastery_refs__ = { [this.uid]: { ...this } };
  globalThis.__schemastery_refs__[this.uid] = JSON.parse(JSON.stringify({ ...this }));
  const result = {
    uid: this.uid,
    refs: globalThis.__schemastery_refs__
  };
  globalThis.__schemastery_refs__ = void 0;
  return result;
};
Schema.prototype.set = function set(key, value) {
  this.dict[key] = value;
  return this;
};
Schema.prototype.push = function push(value) {
  this.list.push(value);
  return this;
};
function mergeDesc(original, messages) {
  const result = typeof original === "string" ? { "": original } : { ...original };
  for (const locale in messages) {
    const value = messages[locale];
    if (value?.$description || value?.$desc) result[locale] = value.$description || value.$desc;
    else if (typeof value === "string") result[locale] = value;
  }
  return result;
}
function getInner(value) {
  return value?.$value ?? value?.$inner;
}
function extractKeys(data) {
  return filterKeys(data ?? {}, (key) => !key.startsWith("$"));
}
Schema.prototype.i18n = function i18n(messages) {
  const schema = Schema(this);
  const desc = mergeDesc(schema.meta.description, messages);
  if (Object.keys(desc).length) schema.meta.description = desc;
  if (schema.dict) schema.dict = mapValues(schema.dict, (inner, key) => {
    return inner.i18n(mapValues(messages, (data) => getInner(data)?.[key] ?? data?.[key]));
  });
  if (schema.list) schema.list = schema.list.map((inner, index) => {
    return inner.i18n(mapValues(messages, (data = {}) => {
      if (Array.isArray(getInner(data))) return getInner(data)[index];
      if (Array.isArray(data)) return data[index];
      return extractKeys(data);
    }));
  });
  if (schema.inner) schema.inner = schema.inner.i18n(mapValues(messages, (data) => {
    if (getInner(data)) return getInner(data);
    return extractKeys(data);
  }));
  if (schema.sKey) schema.sKey = schema.sKey.i18n(mapValues(messages, (data) => data?.$key));
  return schema;
};
Schema.prototype.extra = function extra(key, value) {
  const schema = Schema(this);
  schema.meta = {
    ...schema.meta,
    [key]: value
  };
  return schema;
};
for (const key of [
  "required",
  "disabled",
  "collapse",
  "hidden",
  "loose"
]) Object.assign(Schema.prototype, { [key](value = true) {
  const schema = Schema(this);
  schema.meta = {
    ...schema.meta,
    [key]: value
  };
  return schema;
} });
Schema.prototype.deprecated = function deprecated() {
  const schema = Schema(this);
  schema.meta.badges ||= [];
  schema.meta.badges.push({
    text: "deprecated",
    type: "danger"
  });
  return schema;
};
Schema.prototype.experimental = function experimental() {
  const schema = Schema(this);
  schema.meta.badges ||= [];
  schema.meta.badges.push({
    text: "experimental",
    type: "warning"
  });
  return schema;
};
Schema.prototype.pattern = function pattern(regexp) {
  const schema = Schema(this);
  const pattern2 = pick(regexp, ["source", "flags"]);
  schema.meta = {
    ...schema.meta,
    pattern: pattern2
  };
  return schema;
};
Schema.prototype.simplify = function simplify(value) {
  if (isVolatile(value)) value = value.get();
  if (deepEqual(value, this.meta.default, this.type === "dict")) return null;
  if (isNullable(value)) return value;
  if (this.type === "object" || this.type === "dict") {
    const result = {};
    for (const key in value) {
      const item = (this.type === "object" ? this.dict[key] : this.inner)?.simplify(value[key]);
      if (this.type === "dict" || !isNullable(item)) result[key] = item;
    }
    if (deepEqual(result, this.meta.default, this.type === "dict")) return null;
    return result;
  } else if (this.type === "array" || this.type === "tuple") {
    const result = [];
    value.forEach((value2, index) => {
      const schema = this.type === "array" ? this.inner : this.list[index];
      const item = schema ? schema.simplify(value2) : value2;
      result.push(item);
    });
    return result;
  } else if (this.type === "intersect") {
    const result = {};
    for (const item of this.list) Object.assign(result, item.simplify(value));
    return result;
  } else if (this.type === "union") for (const schema of this.list) try {
    Schema.resolve(value, schema, {});
    return schema.simplify(value);
  } catch {
  }
  return value;
};
Schema.prototype.toString = function toString(inline) {
  return formatters[this.type]?.(this, inline) ?? `Schema<${this.type}>`;
};
Schema.prototype.role = function role(role, extra2) {
  const schema = Schema(this);
  schema.meta = {
    ...schema.meta,
    role,
    extra: extra2
  };
  return schema;
};
for (const key of [
  "default",
  "link",
  "comment",
  "description",
  "max",
  "min",
  "step"
]) Object.assign(Schema.prototype, { [key](value) {
  const schema = Schema(this);
  schema.meta = {
    ...schema.meta,
    [key]: value
  };
  return schema;
} });
Schema.prototype.volatile = function volatile() {
  if (this.meta.volatile) throw new TypeError("volatile schema is already wrapped");
  return this.extra("volatile", true);
};
var resolvers = {};
var checkedVolatile = Symbol("checked-volatile-schema");
function validateVolatileSchema(schema, path = [], blocked = false, seen = /* @__PURE__ */ new Map()) {
  const states = seen.get(schema) ?? /* @__PURE__ */ new Set();
  if (states.has(blocked)) return;
  states.add(blocked);
  seen.set(schema, states);
  if (schema.meta?.volatile && blocked) throw new ValidationError("volatile fields require a fixed object path without an enclosing volatile field", { path });
  const nested = blocked || !!schema.meta?.volatile;
  if (schema.dict) for (const [key, child] of Object.entries(schema.dict)) validateVolatileSchema(child, [...path, key], nested, seen);
  if (schema.sKey) validateVolatileSchema(schema.sKey, [...path, "<key>"], true, seen);
  if (schema.inner && (schema.type !== "lazy" || schema.inner[kSchema])) validateVolatileSchema(schema.inner, [...path, "*"], true, seen);
  if (schema.list) for (let index = 0; index < schema.list.length; index++) validateVolatileSchema(schema.list[index], [...path, String(index)], true, seen);
}
Schema.extend = function extend(type, resolve2) {
  resolvers[type] = resolve2;
};
Schema.resolve = function resolve(data, schema, options = {}, strict = false) {
  if (!schema) return [data];
  if (!options[checkedVolatile]) {
    validateVolatileSchema(schema, options.path);
    options = {
      ...options,
      [checkedVolatile]: true
    };
  }
  if (schema.meta?.volatile) {
    const inner = Schema(schema);
    inner.meta = {
      ...schema.meta,
      volatile: false
    };
    const [value, adapted] = Schema.resolve(data, inner, options, strict);
    try {
      return [createVolatile(value), adapted];
    } catch (error) {
      throw new ValidationError(error instanceof Error ? error.message : String(error), options);
    }
  }
  if (options.ignore?.(data, schema)) return [data];
  if (isNullable(data) && schema.type !== "lazy") {
    if (schema.meta.required) throw new ValidationError(`missing required value`, options);
    let current = schema;
    let fallback = schema.meta.default;
    while (current?.type === "intersect" && isNullable(fallback)) {
      current = current.list[0];
      fallback = current?.meta.default;
    }
    if (isNullable(fallback)) return [data];
    data = clone(fallback);
  }
  const callback = resolvers[schema.type];
  if (!callback) throw new ValidationError(`unsupported type "${schema.type}"`, options);
  try {
    return callback(data, schema, options, strict);
  } catch (error) {
    if (!schema.meta.loose) throw error;
    return [schema.meta.default];
  }
};
Schema.from = function from(source) {
  if (isNullable(source)) return Schema.any();
  else if ([
    "string",
    "number",
    "boolean"
  ].includes(typeof source)) return Schema.const(source).required();
  else if (source[kSchema]) return source;
  else if (typeof source === "function") switch (source) {
    case String:
      return Schema.string().required();
    case Number:
      return Schema.number().required();
    case Boolean:
      return Schema.boolean().required();
    case Function:
      return Schema.function().required();
    default:
      return Schema.is(source).required();
  }
  else throw new TypeError(`cannot infer schema from ${source}`);
};
Schema.lazy = function lazy(builder) {
  const toJSON2 = () => {
    if (!schema.inner[kSchema]) {
      schema.inner = schema.builder();
      schema.inner.meta = {
        ...schema.meta,
        ...schema.inner.meta
      };
    }
    return schema.inner.toJSON();
  };
  const schema = new Schema({
    type: "lazy",
    builder,
    inner: { toJSON: toJSON2 }
  });
  return schema;
};
Schema.natural = function natural() {
  return Schema.number().step(1).min(0);
};
Schema.percent = function percent() {
  return Schema.number().step(0.01).min(0).max(1).role("slider");
};
Schema.date = function date() {
  return Schema.union([Schema.is(Date), Schema.transform(Schema.string().role("datetime"), (value, options) => {
    const date2 = new Date(value);
    if (isNaN(+date2)) throw new ValidationError(`invalid date "${value}"`, options);
    return date2;
  }, true)]);
};
Schema.regExp = function regExp(flag = "") {
  return Schema.union([Schema.is(RegExp), Schema.transform(Schema.string().role("regexp", { flag }), (value, options) => {
    try {
      return new RegExp(value, flag);
    } catch (e) {
      throw new ValidationError(e.message, options);
    }
  }, true)]);
};
Schema.arrayBuffer = function arrayBuffer(encoding) {
  return Schema.union([
    Schema.is(ArrayBuffer),
    Schema.is(SharedArrayBuffer),
    Schema.transform(Schema.any(), (value, options) => {
      if (Binary.isSource(value)) return Binary.fromSource(value);
      throw new ValidationError(`expected ArrayBufferSource but got ${value}`, options);
    }, true),
    ...encoding ? [Schema.transform(Schema.string(), (value, options) => {
      try {
        return encoding === "base64" ? Binary.fromBase64(value) : Binary.fromHex(value);
      } catch (e) {
        throw new ValidationError(e.message, options);
      }
    }, true)] : []
  ]);
};
Schema.extend("lazy", (data, schema, options, strict) => {
  if (!schema.inner[kSchema]) {
    schema.inner = schema.builder();
    schema.inner.meta = {
      ...schema.meta,
      ...schema.inner.meta
    };
    validateVolatileSchema(schema.inner, options.path, true);
  }
  return Schema.resolve(data, schema.inner, options, strict);
});
Schema.extend("any", (data) => {
  return [data];
});
Schema.extend("never", (data, _, options) => {
  throw new ValidationError(`expected nullable but got ${data}`, options);
});
Schema.extend("const", (data, { value }, options) => {
  if (deepEqual(data, value)) return [value];
  throw new ValidationError(`expected ${value} but got ${data}`, options);
});
function checkWithinRange(data, meta, description, options, skipMin = false) {
  const { max = Infinity, min = -Infinity } = meta;
  if (data > max) throw new ValidationError(`expected ${description} <= ${max} but got ${data}`, options);
  if (data < min && !skipMin) throw new ValidationError(`expected ${description} >= ${min} but got ${data}`, options);
}
Schema.extend("string", (data, { meta }, options) => {
  if (typeof data !== "string") throw new ValidationError(`expected string but got ${data}`, options);
  if (meta.pattern) {
    const regexp = new RegExp(meta.pattern.source, meta.pattern.flags);
    if (!regexp.test(data)) throw new ValidationError(`expect string to match regexp ${regexp}`, options);
  }
  checkWithinRange(data.length, meta, "string length", options);
  return [data];
});
function decimalShift(data, digits) {
  const str = data.toString();
  if (str.includes("e")) return data * Math.pow(10, digits);
  const index = str.indexOf(".");
  if (index === -1) return data * Math.pow(10, digits);
  const frac = str.slice(index + 1);
  const integer = str.slice(0, index);
  if (frac.length <= digits) return +(integer + frac.padEnd(digits, "0"));
  return +(integer + frac.slice(0, digits) + "." + frac.slice(digits));
}
function isMultipleOf(data, min, step) {
  step = Math.abs(step);
  if (!/^\d+\.\d+$/.test(step.toString())) return (data - min) % step === 0;
  const index = step.toString().indexOf(".");
  const digits = step.toString().slice(index + 1).length;
  return Math.abs(decimalShift(data, digits) - decimalShift(min, digits)) % decimalShift(step, digits) === 0;
}
Schema.extend("number", (data, { meta }, options) => {
  if (typeof data !== "number") throw new ValidationError(`expected number but got ${data}`, options);
  checkWithinRange(data, meta, "number", options);
  const { step } = meta;
  if (step && !isMultipleOf(data, meta.min ?? 0, step)) throw new ValidationError(`expected number multiple of ${step} but got ${data}`, options);
  return [data];
});
Schema.extend("boolean", (data, _, options) => {
  if (typeof data === "boolean") return [data];
  throw new ValidationError(`expected boolean but got ${data}`, options);
});
Schema.extend("bitset", (data, { bits, meta }, options) => {
  let value = 0, keys = [];
  if (typeof data === "number") {
    value = data;
    for (const key in bits) if (data & bits[key]) keys.push(key);
  } else if (Array.isArray(data)) {
    keys = data;
    for (const key of keys) {
      if (typeof key !== "string") throw new ValidationError(`expected string but got ${key}`, options);
      if (key in bits) value |= bits[key];
    }
  } else throw new ValidationError(`expected number or array but got ${data}`, options);
  if (value === meta.default) return [value];
  return [value, keys];
});
Schema.extend("function", (data, _, options) => {
  if (typeof data === "function") return [data];
  throw new ValidationError(`expected function but got ${data}`, options);
});
Schema.extend("is", (data, { constructor }, options) => {
  if (typeof constructor === "function") {
    if (data instanceof constructor) return [data];
    throw new ValidationError(`expected ${constructor.name} but got ${data}`, options);
  } else {
    if (isNullable(data)) throw new ValidationError(`expected ${constructor} but got ${data}`, options);
    let prototype = Object.getPrototypeOf(data);
    while (prototype) {
      if (prototype.constructor?.name === constructor) return [data];
      prototype = Object.getPrototypeOf(prototype);
    }
    throw new ValidationError(`expected ${constructor} but got ${data}`, options);
  }
});
function property(data, key, schema, options) {
  try {
    const [value, adapted] = Schema.resolve(data[key], schema, {
      ...options,
      path: [...options.path || [], key]
    });
    if (adapted !== void 0) data[key] = adapted;
    return value;
  } catch (e) {
    if (!options?.autofix) throw e;
    delete data[key];
    return schema.meta.volatile ? createVolatile(schema.meta.default) : schema.meta.default;
  }
}
Schema.extend("array", (data, { inner, meta }, options) => {
  if (!Array.isArray(data)) throw new ValidationError(`expected array but got ${data}`, options);
  checkWithinRange(data.length, meta, "array length", options, !isNullable(inner.meta.default));
  return [data.map((_, index) => property(data, index, inner, options))];
});
Schema.extend("dict", (data, { inner, sKey }, options, strict) => {
  if (!isPlainObject(data)) throw new ValidationError(`expected object but got ${data}`, options);
  const result = {};
  for (const key in data) {
    let rKey;
    try {
      rKey = Schema.resolve(key, sKey, options)[0];
    } catch (error) {
      if (strict) continue;
      throw error;
    }
    result[rKey] = property(data, key, inner, options);
    data[rKey] = data[key];
    if (key !== rKey) delete data[key];
  }
  return [result];
});
Schema.extend("tuple", (data, { list }, options, strict) => {
  if (!Array.isArray(data)) throw new ValidationError(`expected array but got ${data}`, options);
  const result = list.map((inner, index) => property(data, index, inner, options));
  if (strict) return [result];
  result.push(...data.slice(list.length));
  return [result];
});
function merge(result, data) {
  for (const key in data) {
    if (key in result) continue;
    result[key] = data[key];
  }
}
Schema.extend("object", (data, { dict }, options, strict) => {
  if (!isPlainObject(data)) throw new ValidationError(`expected object but got ${data}`, options);
  const result = {};
  for (const key in dict) {
    const value = property(data, key, dict[key], options);
    if (!isNullable(value) || key in data) result[key] = value;
  }
  if (!strict) merge(result, data);
  return [result];
});
Schema.extend("union", (data, { list, toString: toString2 }, options, strict) => {
  const messages = [];
  for (const inner of list) try {
    return Schema.resolve(data, inner, options, strict);
  } catch (error) {
    messages.push(error);
  }
  throw new ValidationError(`expected ${toString2()} but got ${JSON.stringify(data)}`, options);
});
Schema.extend("intersect", (data, { list, toString: toString2 }, options, strict) => {
  if (!list.length) return [data];
  let result;
  for (const inner of list) {
    const value = Schema.resolve(data, inner, options, true)[0];
    if (isNullable(value)) continue;
    if (isNullable(result)) result = value;
    else if (typeof result !== typeof value) throw new ValidationError(`expected ${toString2()} but got ${JSON.stringify(data)}`, options);
    else if (typeof value === "object") merge(result ??= {}, value);
    else if (result !== value) throw new ValidationError(`expected ${toString2()} but got ${JSON.stringify(data)}`, options);
  }
  if (!strict && isPlainObject(data)) merge(result, data);
  return [result];
});
Schema.extend("transform", (data, { inner, callback, preserve }, options) => {
  const [result, adapted = data] = Schema.resolve(data, inner, options, true);
  if (preserve) return [callback(result)];
  else return [callback(result), callback(adapted)];
});
var formatters = {};
function defineMethod(name2, keys, format) {
  formatters[name2] = format;
  Object.assign(Schema, { [name2](...args) {
    const schema = new Schema({ type: name2 });
    keys.forEach((key, index) => {
      switch (key) {
        case "sKey":
          schema.sKey = args[index] ?? Schema.string();
          break;
        case "inner":
          schema.inner = Schema.from(args[index]);
          break;
        case "list":
          schema.list = args[index].map(Schema.from);
          break;
        case "dict":
          schema.dict = mapValues(args[index], Schema.from);
          break;
        case "bits":
          schema.bits = {};
          for (const key2 in args[index]) {
            if (typeof args[index][key2] !== "number") continue;
            schema.bits[key2] = args[index][key2];
          }
          break;
        case "callback": {
          const callback = schema.callback = args[index];
          callback["toJSON"] ||= () => callback.toString();
          break;
        }
        case "constructor": {
          const constructor = schema.constructor = args[index];
          if (typeof constructor === "function") constructor["toJSON"] ||= () => constructor["name"];
          break;
        }
        default:
          schema[key] = args[index];
      }
    });
    if (name2 === "object" || name2 === "dict") schema.meta.default = {};
    else if (name2 === "array" || name2 === "tuple") schema.meta.default = [];
    else if (name2 === "bitset") schema.meta.default = 0;
    return schema;
  } });
}
defineMethod("is", ["constructor"], ({ constructor }) => {
  if (typeof constructor === "function") return constructor.name;
  else return constructor;
});
defineMethod("any", [], () => "any");
defineMethod("never", [], () => "never");
defineMethod("const", ["value"], ({ value }) => typeof value === "string" ? JSON.stringify(value) : value);
defineMethod("string", [], () => "string");
defineMethod("number", [], () => "number");
defineMethod("boolean", [], () => "boolean");
defineMethod("bitset", ["bits"], () => "bitset");
defineMethod("function", [], () => "function");
defineMethod("array", ["inner"], ({ inner }) => `${inner.toString(true)}[]`);
defineMethod("dict", ["inner", "sKey"], ({ inner, sKey }) => `{ [key: ${sKey.toString()}]: ${inner.toString()} }`);
defineMethod("tuple", ["list"], ({ list }) => `[${list.map((inner) => inner.toString()).join(", ")}]`);
defineMethod("object", ["dict"], ({ dict }) => {
  if (Object.keys(dict).length === 0) return "{}";
  return `{ ${Object.entries(dict).map(([key, inner]) => {
    return `${key}${inner.meta.required ? "" : "?"}: ${inner.toString()}`;
  }).join(", ")} }`;
});
defineMethod("union", ["list"], ({ list }, inline) => {
  const result = list.map(({ toString: format }) => format()).join(" | ");
  return inline ? `(${result})` : result;
});
defineMethod("intersect", ["list"], ({ list }) => {
  return `${list.map((inner) => inner.toString(true)).join(" & ")}`;
});
defineMethod("transform", [
  "inner",
  "callback",
  "preserve"
], ({ inner }, isInner) => inner.toString(isInner));

// src/access-login-retry.js
import { posix } from "node:path";
var ACCESS_LOGIN_RETRY_COOKIE = "__Host-easydsh_access_retry";
var ACCESS_LOGIN_RETRY_HEADERS = Object.freeze({
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; script-src 'sha256-9gOBGqEQINNDuds+tkXbNzih6klbz+KeCyxEj4KRLeM='; base-uri 'none'; form-action 'none'",
  "set-cookie": `${ACCESS_LOGIN_RETRY_COOKIE}=1; Path=/; Max-Age=30; HttpOnly; SameSite=Lax; Secure`
});
var ACCESS_LOGIN_RETRY_CLEAR_COOKIE = `${ACCESS_LOGIN_RETRY_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`;
var ACCESS_LOGIN_RETRY_HTML = [
  "<!doctype html>",
  '<html lang="en">',
  "<head>",
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  "<title>EasyDSH</title>",
  "<script>location.reload()</script>",
  "</head>",
  "<body>",
  '<p><a href="">Continue to EasyDSH</a></p>',
  "</body>",
  "</html>",
  ""
].join("\n");
function hasCookie(headers, name2) {
  const raw = headers?.cookie;
  if (typeof raw !== "string") return false;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === name2) return true;
  }
  return false;
}
function isPublicHost(host, publicHostname) {
  if (typeof host !== "string" || host === "") return false;
  let url;
  try {
    url = new URL(`https://${host}`);
  } catch {
    return false;
  }
  return url.username === "" && url.password === "" && url.hostname === publicHostname && url.port === "" && url.pathname === "/" && url.search === "" && url.hash === "";
}
function isPublicOrigin(origin, publicHostname) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  return url.protocol === "https:" && url.username === "" && url.password === "" && url.hostname === publicHostname && url.port === "";
}
function isIndexPath(requestUrl) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(requestUrl ?? "/", "http://dsh.invalid").pathname);
  } catch {
    return false;
  }
  if (pathname.includes("\0")) return false;
  const normalized = posix.normalize(pathname);
  return normalized === "/" || normalized === "/index.html";
}
function isAccessLoginNavigation(request, publicHostname) {
  if (request === null || typeof request !== "object" || request.method !== "GET") return false;
  const headers = request.headers;
  if (headers === null || typeof headers !== "object") return false;
  if (headers["sec-fetch-site"] !== "cross-site") return false;
  if (headers["sec-fetch-mode"] !== "navigate" || headers["sec-fetch-dest"] !== "document") return false;
  if (!isPublicHost(headers.host, publicHostname)) return false;
  if (headers.origin !== void 0 && !isPublicOrigin(headers.origin, publicHostname)) return false;
  return isIndexPath(request.url);
}

// src/jwt.js
import { createPublicKey, verify as verifySignature } from "node:crypto";

// src/errors.js
function errorMessage(error) {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

// src/jwt.js
var BASE64URL = /^[A-Za-z0-9_-]+$/;
var MAX_TOKEN_LENGTH = 8 * 1024;
var MAX_JWKS_BYTES = 64 * 1024;
var MAX_JWKS_KEYS = 16;
var MAX_JWKS_SCAN_KEYS = 128;
var MAX_JWT_SECONDS = 864e10;
var EMAIL_ENTRY = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
var DOMAIN_ENTRY = /^@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
var SUB_ENTRY = /^sub:\S+$/;
var MAX_CLOCK_SKEW_SECONDS = 120;
function normalizeIssuer(raw) {
  let value = String(raw ?? "").trim();
  if (value === "") throw new Error("teamDomain \u5FC5\u586B\uFF0C\u4F8B\u5982 https://your-team.cloudflareaccess.com");
  if (!value.includes("://") && value.includes(":") && (value.match(/:/g)?.length ?? 0) >= 2) {
    throw new Error("teamDomain \u5FC5\u987B\u662F DNS \u57DF\u540D\uFF0C\u4E0D\u80FD\u662F IP \u5730\u5740");
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && value.toLowerCase() !== "localhost" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(value)) {
    value = `${value}.cloudflareaccess.com`;
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value}`;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("teamDomain \u5FC5\u987B\u662F\u6709\u6548\u7684 https \u5730\u5740");
  }
  if (url.protocol !== "https:") throw new Error("teamDomain \u5FC5\u987B\u4F7F\u7528 https");
  if (url.username !== "" || url.password !== "") throw new Error("teamDomain \u4E0D\u80FD\u5305\u542B\u7528\u6237\u540D\u6216\u5BC6\u7801");
  if (url.port !== "") throw new Error("teamDomain \u5FC5\u987B\u4F7F\u7528\u6807\u51C6 https \u7AEF\u53E3 443");
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (hostname.includes(":") || /^\d+(?:\.\d+){3}$/.test(hostname)) {
    throw new Error("teamDomain \u5FC5\u987B\u662F DNS \u57DF\u540D\uFF0C\u4E0D\u80FD\u662F IP \u5730\u5740");
  }
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    throw new Error("teamDomain \u4E0D\u80FD\u662F loopback \u4E3B\u673A\u540D");
  }
  if (!hostname.includes(".")) throw new Error("teamDomain \u5FC5\u987B\u662F\u5B8C\u6574\u57DF\u540D\uFF08\u4F8B\u5982 your-team.cloudflareaccess.com\uFF09");
  return `https://${hostname}`;
}
function decodeJsonSegment(segment) {
  if (typeof segment !== "string" || !BASE64URL.test(segment)) return void 0;
  try {
    const value = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
  } catch {
    return void 0;
  }
}
function decodeJwt(token) {
  if (typeof token !== "string") return void 0;
  const compact = token.trim();
  if (compact === "" || compact.length > MAX_TOKEN_LENGTH) return void 0;
  const parts = compact.split(".");
  if (parts.length !== 3 || !BASE64URL.test(parts[2])) return void 0;
  const header = decodeJsonSegment(parts[0]);
  const payload = decodeJsonSegment(parts[1]);
  if (header === void 0 || payload === void 0) return void 0;
  return {
    header,
    payload,
    signingInput: `${parts[0]}.${parts[1]}`,
    signature: Buffer.from(parts[2], "base64url")
  };
}
function verifyAccessJwt(token, { issuer, audience, clockSkewSeconds = 30, keys, now = Date.now() }) {
  if (typeof audience !== "string" || audience.trim() === "") return { ok: false, reason: "audience" };
  if (typeof clockSkewSeconds !== "number" || !Number.isFinite(clockSkewSeconds) || clockSkewSeconds < 0 || clockSkewSeconds > MAX_CLOCK_SKEW_SECONDS) {
    return { ok: false, reason: "clock-skew" };
  }
  if (!Number.isFinite(now) || now < 0) return { ok: false, reason: "clock" };
  if (!(keys instanceof Map)) return { ok: false, reason: "keys" };
  const decoded = decodeJwt(token);
  if (decoded === void 0) return { ok: false, reason: "malformed" };
  const { header, payload } = decoded;
  if (header.alg !== "RS256") return { ok: false, reason: "algorithm" };
  if (typeof header.kid !== "string" || header.kid === "") return { ok: false, reason: "key-id" };
  const key = keys.get(header.kid);
  if (key === void 0) return { ok: false, reason: "unknown-key", unknownKid: true };
  let signatureValid = false;
  try {
    signatureValid = verifySignature("RSA-SHA256", Buffer.from(decoded.signingInput), key, decoded.signature);
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) return { ok: false, reason: "signature" };
  const expectedIssuer = normalizeIssuer(issuer);
  const claimIssuer = typeof payload.iss === "string" ? payload.iss.replace(/\/+$/, "") : "";
  if (claimIssuer !== expectedIssuer) return { ok: false, reason: "issuer" };
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audiences.includes(audience)) return { ok: false, reason: "audience" };
  if (typeof payload.sub !== "string" || payload.sub === "") return { ok: false, reason: "subject" };
  const validTime = (value) => typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_JWT_SECONDS;
  const nowSeconds = now / 1e3;
  if (!validTime(payload.exp)) return { ok: false, reason: "expiry" };
  if (nowSeconds >= payload.exp + clockSkewSeconds) return { ok: false, reason: "expired" };
  if (payload.nbf !== void 0) {
    if (!validTime(payload.nbf)) return { ok: false, reason: "not-before" };
    if (nowSeconds < payload.nbf - clockSkewSeconds) return { ok: false, reason: "not-before" };
  }
  if (payload.iat !== void 0) {
    if (!validTime(payload.iat)) return { ok: false, reason: "issued-at" };
    if (nowSeconds < payload.iat - clockSkewSeconds) return { ok: false, reason: "issued-at" };
  }
  return { ok: true, claims: payload };
}
function isAllowedIdentityEntry(entry) {
  return typeof entry === "string" && (EMAIL_ENTRY.test(entry) || DOMAIN_ENTRY.test(entry) || SUB_ENTRY.test(entry));
}
function isIdentityAllowed(claims, allowedIdentities) {
  if (!Array.isArray(allowedIdentities)) return false;
  if (allowedIdentities.length === 0) return true;
  const email = typeof claims.email === "string" ? claims.email : "";
  const at = email.lastIndexOf("@");
  const domain = at > 0 ? email.slice(at + 1).toLowerCase() : "";
  const sub = typeof claims.sub === "string" ? claims.sub : "";
  for (const entry of allowedIdentities) {
    const value = String(entry).trim();
    if (value === "") continue;
    if (value.startsWith("@")) {
      if (domain !== "" && domain === value.slice(1).toLowerCase()) return true;
    } else if (value.startsWith("sub:")) {
      if (sub !== "" && sub === value.slice(4)) return true;
    } else if (email !== "" && email.toLowerCase() === value.toLowerCase()) {
      return true;
    }
  }
  return false;
}
function parseJwks(document) {
  if (document === null || typeof document !== "object" || !Array.isArray(document.keys)) {
    throw new Error("JWKS \u54CD\u5E94\u7F3A\u5C11 keys \u6570\u7EC4");
  }
  const keys = /* @__PURE__ */ new Map();
  let scanned = 0;
  for (const jwk of document.keys) {
    if (scanned >= MAX_JWKS_SCAN_KEYS) break;
    scanned += 1;
    if (jwk === null || typeof jwk !== "object" || jwk.kty !== "RSA") continue;
    if (typeof jwk.kid !== "string" || jwk.kid === "") continue;
    if (jwk.use !== void 0 && jwk.use !== "sig") continue;
    if (jwk.alg !== void 0 && jwk.alg !== "RS256") continue;
    try {
      const key = createPublicKey({ key: jwk, format: "jwk" });
      if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) continue;
      keys.set(jwk.kid, key);
      if (keys.size >= MAX_JWKS_KEYS) break;
    } catch {
    }
  }
  if (keys.size === 0) throw new Error("JWKS \u4E2D\u6CA1\u6709\u53EF\u7528\u7684 RS256 \u516C\u94A5");
  return keys;
}
async function fetchJwks(issuer, { fetchImpl = globalThis.fetch, timeoutMs = 5e3 } = {}) {
  const response = await fetchImpl(`${issuer}/cdn-cgi/access/certs`, {
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) {
    await discardBody(response);
    throw new Error(`JWKS \u8BF7\u6C42\u5931\u8D25\uFF08HTTP ${response.status}\uFF09`);
  }
  const declaredLength = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_JWKS_BYTES) {
    await discardBody(response);
    throw new Error("JWKS \u54CD\u5E94\u8FC7\u5927");
  }
  const text = await readBoundedBody(response);
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    throw new Error("JWKS \u54CD\u5E94\u4E0D\u662F JSON");
  }
  return parseJwks(document);
}
async function discardBody(response) {
  try {
    await response.body?.cancel?.();
  } catch {
  }
}
async function readBoundedBody(response) {
  const body = response.body;
  if (body !== null && body !== void 0 && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    for (; ; ) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.byteLength;
      if (total > MAX_JWKS_BYTES) {
        await reader.cancel().catch(() => void 0);
        throw new Error("JWKS \u54CD\u5E94\u8FC7\u5927");
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > MAX_JWKS_BYTES) throw new Error("JWKS \u54CD\u5E94\u8FC7\u5927");
  return text;
}
var JwksCache = class {
  #issuer;
  #fetchImpl;
  #logger;
  #logPrefix;
  #now;
  #refreshIntervalMs;
  #retryMs;
  #minRefreshIntervalMs;
  #timeoutMs;
  #maxStaleMs;
  #keys = /* @__PURE__ */ new Map();
  #keysFetchedAt = 0;
  #timer;
  #inFlight;
  #stopped = false;
  #generation = 0;
  #lastAttempt = 0;
  constructor({
    issuer,
    fetchImpl = globalThis.fetch,
    logger,
    logPrefix = "easydsh",
    now = Date.now,
    refreshIntervalMs = 6 * 60 * 60 * 1e3,
    retryMs = 60 * 1e3,
    minRefreshIntervalMs = 15 * 1e3,
    timeoutMs = 5e3,
    maxStaleMs = 24 * 60 * 60 * 1e3
  }) {
    this.#issuer = normalizeIssuer(issuer);
    this.#fetchImpl = fetchImpl;
    this.#logger = logger;
    this.#logPrefix = logPrefix;
    this.#now = now;
    this.#refreshIntervalMs = refreshIntervalMs;
    this.#retryMs = retryMs;
    this.#minRefreshIntervalMs = minRefreshIntervalMs;
    this.#timeoutMs = timeoutMs;
    this.#maxStaleMs = maxStaleMs;
  }
  /** Last successfully loaded keys, kid -> KeyObject. */
  get keys() {
    if (this.#keys.size > 0 && this.#now() - this.#keysFetchedAt > this.#maxStaleMs) {
      this.#keys = /* @__PURE__ */ new Map();
      this.#logger?.warn?.(`${this.#logPrefix}: JWKS \u516C\u94A5\u7F13\u5B58\u8D85\u8FC7\u6700\u957F\u9648\u65E7\u671F\uFF0C\u5DF2\u6E05\u7A7A\u5E76\u89E6\u53D1\u5237\u65B0`);
      this.maybeRefresh();
    }
    return this.#keys;
  }
  /**
   * Refresh keys. Concurrent callers share one request. Resolves false on failure.
   * @returns whether the cache was updated by this call.
   */
  refresh() {
    if (this.#stopped) return Promise.resolve(false);
    if (this.#inFlight !== void 0) return this.#inFlight;
    this.#lastAttempt = this.#now();
    const generation = this.#generation;
    const run = (async () => {
      try {
        const keys = await fetchJwks(this.#issuer, { fetchImpl: this.#fetchImpl, timeoutMs: this.#timeoutMs });
        if (this.#stopped || generation !== this.#generation) return false;
        this.#keys = keys;
        this.#keysFetchedAt = this.#now();
        this.#schedule(this.#refreshIntervalMs);
        return true;
      } catch (error) {
        if (this.#stopped || generation !== this.#generation) return false;
        if (this.#keys.size > 0 && this.#now() - this.#keysFetchedAt > this.#maxStaleMs) {
          this.#keys = /* @__PURE__ */ new Map();
          this.#logger?.warn?.(`${this.#logPrefix}: JWKS \u62C9\u53D6\u5931\u8D25\uFF08${errorMessage(error)}\uFF09\uFF0C\u65E7\u516C\u94A5\u5DF2\u8D85\u8FC7\u6700\u957F\u9648\u65E7\u671F\u5E76\u6E05\u7A7A`);
        } else {
          const kept = this.#keys.size > 0 ? "\u4FDD\u7559\u65E7\u516C\u94A5" : "\u7A0D\u540E\u91CD\u8BD5";
          this.#logger?.warn?.(`${this.#logPrefix}: JWKS \u62C9\u53D6\u5931\u8D25\uFF08${errorMessage(error)}\uFF09\uFF0C${kept}`);
        }
        this.#schedule(this.#retryMs);
        return false;
      }
    })();
    this.#inFlight = run;
    const clear = () => {
      if (this.#inFlight === run) this.#inFlight = void 0;
    };
    run.then(clear, clear);
    return run;
  }
  /** Ask for an early refresh after an unknown kid; throttled by the minimum interval. */
  maybeRefresh() {
    if (this.#stopped || this.#inFlight !== void 0) return;
    if (this.#now() - this.#lastAttempt < this.#minRefreshIntervalMs) return;
    void this.refresh().catch((error) => {
      this.#logger?.warn?.(`${this.#logPrefix}: JWKS \u5237\u65B0\u5F02\u5E38`, error);
    });
  }
  /** Stop timers and ignore any in-flight response. Terminal for this cache. */
  stop() {
    this.#stopped = true;
    this.#generation += 1;
    if (this.#timer !== void 0) {
      clearTimeout(this.#timer);
      this.#timer = void 0;
    }
    this.#inFlight = void 0;
  }
  #schedule(delay) {
    if (this.#timer !== void 0) clearTimeout(this.#timer);
    if (this.#stopped) return;
    this.#timer = setTimeout(() => {
      this.#timer = void 0;
      void this.refresh().catch((error) => {
        this.#logger?.warn?.(`${this.#logPrefix}: JWKS \u5237\u65B0\u5F02\u5E38`, error);
      });
    }, delay);
    this.#timer.unref?.();
  }
};

// src/config.js
var TUNNEL_TOKEN_REF = "CLOUDFLARE_TUNNEL_TOKEN";
var CLOUDFLARE_API_TOKEN_REF = "CLOUDFLARE_API_TOKEN";
var MAX_CLOCK_SKEW_SECONDS2 = 120;
function isLoopbackHostname(hostname) {
  const value = (typeof hostname === "string" ? hostname.toLowerCase() : "").replace(/\.$/, "");
  return value === "localhost" || value.endsWith(".localhost") || value === "[::1]" || value === "::1" || /^127(?:\.\d{1,3}){3}$/.test(value);
}
function normalizePublicHostname(raw) {
  let value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "") throw new Error("publicHostname \u5FC5\u586B\uFF08\u4F8B\u5982 app.example.com\uFF09");
  if (value.includes("\\")) throw new Error("publicHostname \u4E0D\u80FD\u5305\u542B\u53CD\u659C\u6760");
  if (value.includes("://")) {
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      throw new Error("publicHostname \u4E0D\u662F\u6709\u6548\u7684\u4E3B\u673A\u540D");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("publicHostname \u5FC5\u987B\u662F\u4E3B\u673A\u540D\u6216 http(s) \u7F51\u5740");
    }
    if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") {
      throw new Error("publicHostname \u53EA\u80FD\u5305\u542B\u4E3B\u673A\u540D\uFF0C\u4F8B\u5982 https://app.example.com");
    }
    if (parsed.pathname !== "/" && parsed.pathname !== "") {
      throw new Error("publicHostname \u5FC5\u987B\u4E0D\u5E26\u8DEF\u5F84\uFF0C\u4F8B\u5982 https://app.example.com");
    }
    let alternate;
    try {
      alternate = new URL(value.replace(/^[a-z][a-z0-9+.-]*:/i, parsed.protocol === "https:" ? "http:" : "https:"));
    } catch {
      throw new Error("publicHostname \u4E0D\u662F\u6709\u6548\u7684\u4E3B\u673A\u540D");
    }
    if (parsed.port !== "" || alternate.port !== "") {
      throw new Error("publicHostname \u5FC5\u987B\u662F\u4E0D\u5E26\u7AEF\u53E3\u3001\u8DEF\u5F84\u7684\u88F8\u4E3B\u673A\u540D");
    }
    value = parsed.hostname;
  }
  if (value.startsWith("[") || value.includes(":") && (value.match(/:/g)?.length ?? 0) >= 2) {
    throw new Error("publicHostname \u5FC5\u987B\u662F DNS \u57DF\u540D\uFF0C\u4E0D\u80FD\u662F IP \u5730\u5740");
  }
  if (value.includes("://") || /[\s/?#@*:\\]/.test(value)) {
    throw new Error("publicHostname \u5FC5\u987B\u662F\u4E0D\u5E26\u534F\u8BAE\u3001\u7AEF\u53E3\u3001\u8DEF\u5F84\u7684\u88F8\u4E3B\u673A\u540D");
  }
  let url;
  try {
    url = new URL(`http://${value}`);
  } catch {
    throw new Error("publicHostname \u4E0D\u662F\u6709\u6548\u7684\u4E3B\u673A\u540D");
  }
  if (url.port !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
    throw new Error("publicHostname \u5FC5\u987B\u662F\u4E0D\u5E26\u7AEF\u53E3\u3001\u8DEF\u5F84\u7684\u88F8\u4E3B\u673A\u540D");
  }
  const hostname = url.hostname;
  if (/^\d+(?:\.\d+){3}$/.test(hostname)) {
    throw new Error("publicHostname \u5FC5\u987B\u662F DNS \u57DF\u540D\uFF0C\u4E0D\u80FD\u662F IP \u5730\u5740");
  }
  if (isLoopbackHostname(hostname)) throw new Error("publicHostname \u4E0D\u80FD\u662F loopback \u4E3B\u673A\u540D");
  if (!hostname.includes(".") || hostname.endsWith(".")) {
    throw new Error("publicHostname \u5FC5\u987B\u662F\u5E26\u70B9\u7684\u5B8C\u6574\u57DF\u540D\uFF08\u4F8B\u5982 app.example.com\uFF09");
  }
  if (hostname.length > 253) throw new Error("publicHostname \u8FC7\u957F\uFF08\u57DF\u540D\u4E0A\u9650 253 \u4E2A\u5B57\u7B26\uFF09");
  const labels = hostname.split(".");
  if (labels.some((label) => label.length === 0 || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) {
    throw new Error("publicHostname \u5305\u542B\u65E0\u6548\u7684 DNS \u6807\u7B7E\uFF08\u4E0D\u5141\u8BB8\u524D\u5BFC\u70B9\u3001\u8FDE\u7EED\u70B9\u3001\u7A7A\u6807\u7B7E\u6216\u8D85\u957F\u6807\u7B7E\uFF09");
  }
  return hostname;
}
function requireAudience(raw) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value === "") throw new Error("audience \u5FC5\u586B\uFF1ACloudflare Access \u5E94\u7528\u7684 Application Audience (AUD) Tag");
  if (/\s/.test(value)) throw new Error("audience \u4E0D\u80FD\u5305\u542B\u7A7A\u767D\u5B57\u7B26");
  return value;
}
function requireAllowedIdentities(raw) {
  if (!Array.isArray(raw)) throw new Error("allowedIdentities \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u6570\u7EC4");
  const identities = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new Error("allowedIdentities \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u6570\u7EC4\uFF08\u4E0D\u652F\u6301\u975E\u5B57\u7B26\u4E32\u9879\uFF09");
    }
    const value = item.trim();
    if (value === "") continue;
    if (!isAllowedIdentityEntry(value)) {
      throw new Error(`allowedIdentities \u9879 ${JSON.stringify(value)} \u65E0\u6548\uFF1A\u5E94\u4E3A\u5B8C\u6574\u90AE\u7BB1\u3001@\u57DF\u540D \u6216 sub:<subject>`);
    }
    if (!identities.includes(value)) identities.push(value);
  }
  return identities;
}
function requireClockSkew(raw) {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > MAX_CLOCK_SKEW_SECONDS2) {
    throw new Error("clockSkewSeconds \u5FC5\u987B\u662F 0\u2013120 \u4E4B\u95F4\u7684\u6570\u5B57");
  }
  return raw;
}
function normalizeConfig(raw) {
  const config = raw !== null && typeof raw === "object" ? raw : {};
  if (config.enabled !== true) return void 0;
  const publicHostname = normalizePublicHostname(config.publicHostname);
  const issuer = normalizeIssuer(config.teamDomain);
  const audience = requireAudience(config.audience);
  const allowedIdentities = requireAllowedIdentities(config.allowedIdentities);
  const clockSkewSeconds = requireClockSkew(config.clockSkewSeconds);
  return { publicHostname, issuer, audience, allowedIdentities, clockSkewSeconds };
}

// src/cloudflare.js
var DEFAULT_CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";
var DEFAULT_TIMEOUT_MS = 15e3;
var INGRESS_SYNC_TIMEOUT_MS = 18e4;
var LEGACY_DISPLAY_NAMES = Object.freeze(["DSH-Remote"]);
var SHARED_TUNNEL_NAME = "easydsh";
var LEGACY_SHARED_TUNNEL_NAMES = Object.freeze(["dsh-remote"]);
var PAGE_SIZE = 100;
var MAX_PAGES = 20;
var ACCESS_SESSION_DURATION = "720h";
function createBudget(totalMs, externalSignal) {
  const effectiveSignal = externalSignal === void 0 ? AbortSignal.timeout(totalMs) : AbortSignal.any([externalSignal, AbortSignal.timeout(totalMs)]);
  return { externalSignal, effectiveSignal };
}
var writeQueue = Promise.resolve();
function withCloudflareQueue(task) {
  const run = writeQueue.then(task, task);
  writeQueue = run.then(() => void 0, () => void 0);
  return run;
}
var PutFailure = class extends Error {
  constructor(cause) {
    super(cause instanceof Error ? cause.message : "Cloudflare ingress \u5199\u5165\u5931\u8D25");
    this.cause = cause;
  }
};
async function updateTunnelConfiguration({ api, accountId, tunnelId, buildNext, budget, onBeforeWrite }) {
  const attempt = async () => {
    const current = await api.getTunnelConfiguration(accountId, tunnelId);
    const next = buildNext(current);
    if (next === void 0) return "unchanged";
    if (budget.externalSignal?.aborted === true) {
      throw new CloudflareApiError(`Cloudflare API \u8BF7\u6C42\u5DF2\u53D6\u6D88\uFF08PUT configurations ${tunnelId}\uFF09\u3002`, { code: "aborted" });
    }
    if (typeof onBeforeWrite === "function") onBeforeWrite();
    try {
      await api.putTunnelConfiguration(accountId, tunnelId, next);
    } catch (error) {
      throw new PutFailure(error);
    }
    return "updated";
  };
  for (let attemptIndex = 0; ; attemptIndex += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof PutFailure)) throw error;
      const cause = error.cause;
      if (!(cause instanceof CloudflareApiError) || cause.code === "permission" || cause.code === "aborted") {
        throw cause;
      }
      if (cause.code === "timeout" && (budget.externalSignal?.aborted === true || budget.effectiveSignal?.aborted === true)) throw cause;
      if (attemptIndex >= 1) throw cause;
    }
  }
}
function hasNextPage(payload, itemCount, page) {
  const total = payload?.result_info?.total_pages;
  if (typeof total === "number" && Number.isFinite(total)) {
    if (page >= total) return false;
  } else if (itemCount < PAGE_SIZE) {
    return false;
  }
  if (page >= MAX_PAGES) {
    throw new CloudflareApiError(`Cloudflare \u5206\u9875\u7ED3\u679C\u8D85\u8FC7 ${MAX_PAGES} \u9875\u4E0A\u9650\uFF0C\u65E0\u6CD5\u786E\u8BA4\u5B8C\u6574\u96C6\u5408\u3002`, { code: "pagination-truncated" });
  }
  return true;
}
var CloudflareApiError = class extends Error {
  constructor(message, { code = "cloudflare-api-error", status } = {}) {
    super(message);
    this.name = "CloudflareApiError";
    this.code = code;
    this.status = status;
  }
};
var INVISIBLE_TOKEN_CHARS = /[\p{Cf}\u034F\u180E]/gu;
var SAFE_TOKEN_CHARS = /^[A-Za-z0-9_-]+$/;
function normalizeCloudflareApiToken(raw) {
  if (typeof raw !== "string") {
    throw new CloudflareApiError("\u8BF7\u586B\u5199 Cloudflare API Token\u3002", { code: "missing-token" });
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new CloudflareApiError("\u8BF7\u586B\u5199 Cloudflare API Token\u3002", { code: "missing-token" });
  }
  const value = trimmed.replace(INVISIBLE_TOKEN_CHARS, "").trim();
  if (value === "") {
    throw new CloudflareApiError(
      "Cloudflare API Token \u4E0D\u80FD\u53EA\u5305\u542B\u4E0D\u53EF\u89C1\u5B57\u7B26\u3002\u8BF7\u4ECE Cloudflare \u63A7\u5236\u53F0\u91CD\u65B0\u590D\u5236\u5B8C\u6574 Token\u3002",
      { code: "invalid-token-format" }
    );
  }
  if (!SAFE_TOKEN_CHARS.test(value)) {
    throw new CloudflareApiError(
      "Cloudflare API Token \u683C\u5F0F\u4E0D\u6B63\u786E\uFF1A\u53EA\u80FD\u5305\u542B\u5B57\u6BCD\u3001\u6570\u5B57\u3001\u4E0B\u5212\u7EBF\u548C\u8FDE\u5B57\u7B26\uFF0C\u4E0D\u80FD\u5E26\u7A7A\u683C\u3001\u5F15\u53F7\u3001Bearer \u524D\u7F00\u6216\u5176\u4ED6\u7B26\u53F7\u3002\u8BF7\u4ECE Cloudflare \u63A7\u5236\u53F0\u91CD\u65B0\u5B8C\u6574\u590D\u5236 Token\u3002",
      { code: "invalid-token-format" }
    );
  }
  const lower = value.toLowerCase();
  if (lower.startsWith("cfat_")) {
    throw new CloudflareApiError(
      "\u68C0\u6D4B\u5230 Account API Token\uFF08cfat_\uFF09\uFF1BEasyDSH \u9700\u8981\u4F7F\u7528 User API Token\u3002\u8BF7\u5230 Cloudflare \u7684 My Profile \u2192 API Tokens \u521B\u5EFA\uFF0C\u6216\u6539\u7528 cfut_ \u5F00\u5934\u7684\u7528\u6237 Token\u3002",
      { code: "unsupported-token-type" }
    );
  }
  if (lower.startsWith("cfoat_")) {
    throw new CloudflareApiError(
      "\u68C0\u6D4B\u5230 Wrangler OAuth Token\uFF08cfoat_\uFF09\uFF0C\u5B83\u4E0D\u662F Cloudflare API Token\u3002\u8BF7\u5230 Cloudflare \u7684 My Profile \u2192 API Tokens \u521B\u5EFA User API Token\u3002",
      { code: "unsupported-token-type" }
    );
  }
  if (lower.startsWith("cfk_")) {
    throw new CloudflareApiError(
      "\u68C0\u6D4B\u5230 Global API Key\uFF08cfk_\uFF09\uFF0C\u8BF7\u4E0D\u8981\u7528\u5B83\u4EE3\u66FF API Token\u3002\u8BF7\u5230 Cloudflare \u7684 My Profile \u2192 API Tokens \u521B\u5EFA\u6240\u9700\u6743\u9650\u7684 User API Token\u3002",
      { code: "unsupported-token-type" }
    );
  }
  return value;
}
function createCloudflareClient({
  token,
  fetchImpl = globalThis.fetch,
  apiBase = DEFAULT_CLOUDFLARE_API_BASE,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  displayName = "EasyDSH"
}) {
  const bearer = normalizeCloudflareApiToken(token);
  const base = apiBase.replace(/\/+$/, "");
  async function request(method, path, body) {
    const retryable = method === "GET" || method === "HEAD";
    const maxAttempts = retryable ? 3 : 1;
    const retryableStatus = (status) => status === 429 || status === 502 || status === 503 || status === 504;
    const abortedError = () => {
      if (signal?.aborted === true && signal.reason?.name !== "TimeoutError") {
        return new CloudflareApiError(`Cloudflare API \u8BF7\u6C42\u5DF2\u53D6\u6D88\uFF08${method} ${path}\uFF09\u3002`, { code: "aborted" });
      }
      return new CloudflareApiError(`Cloudflare API \u8BF7\u6C42\u8D85\u65F6\uFF08${method} ${path}\uFF09\u3002`, { code: "timeout" });
    };
    for (let attempt = 1; ; attempt += 1) {
      if (signal?.aborted === true) throw abortedError();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const requestSignal = signal === void 0 ? controller.signal : AbortSignal.any([controller.signal, signal]);
      let response;
      let payload;
      try {
        response = await fetchImpl(`${base}${path}`, {
          method,
          redirect: "error",
          headers: {
            authorization: `Bearer ${bearer}`,
            accept: "application/json",
            ...body === void 0 ? {} : { "content-type": "application/json" }
          },
          ...body === void 0 ? {} : { body: JSON.stringify(body) },
          signal: requestSignal
        });
        try {
          payload = await response.json();
        } catch {
          if (controller.signal.aborted || signal?.aborted === true) throw abortedError();
          payload = void 0;
        }
      } catch (error) {
        if (error instanceof CloudflareApiError) throw error;
        if (controller.signal.aborted || signal?.aborted === true) throw abortedError();
        const reason = error instanceof Error ? error.message : String(error);
        throw new CloudflareApiError(`\u65E0\u6CD5\u8FDE\u63A5 Cloudflare API\uFF1A${reason}`, { code: "network" });
      } finally {
        clearTimeout(timer);
      }
      if (!response.ok || payload?.success !== true) {
        if (attempt < maxAttempts && retryableStatus(response.status)) {
          const rawRetryAfter = response.headers?.get?.("retry-after")?.trim() ?? "";
          const retryAfter = rawRetryAfter === "" ? Number.NaN : Number(rawRetryAfter);
          const waitMs = Number.isFinite(retryAfter) && retryAfter >= 0 ? Math.min(retryAfter * 1e3, 5e3) : 150 * 2 ** (attempt - 1);
          try {
            await waitForRetry(waitMs, signal);
          } catch {
            throw abortedError();
          }
          continue;
        }
        const details = Array.isArray(payload?.errors) ? payload.errors.map((item) => {
          if (item === null || typeof item !== "object") return "";
          const message = typeof item.message === "string" ? item.message : "";
          return message === "" ? "" : item.code === void 0 ? message : `${message}\uFF08${item.code}\uFF09`;
        }).filter(Boolean).join("\uFF1B") : "";
        const hint = response.status === 401 || response.status === 403 ? " \u8BF7\u786E\u8BA4 API Token \u5B8C\u6574\u6709\u6548\uFF0C\u4E14\u5177\u6709\u6240\u9700\u6743\u9650\u4E0E\u8D26\u6237/\u57DF\u540D\u8303\u56F4\u3002" : "";
        throw new CloudflareApiError(
          `Cloudflare API \u8BF7\u6C42\u5931\u8D25\uFF08${method} ${path}\uFF0CHTTP ${response.status}\uFF09${details === "" ? "" : `\uFF1A${details}`}${hint}`,
          { code: response.status === 401 || response.status === 403 ? "permission" : "api-error", status: response.status }
        );
      }
      return payload;
    }
  }
  async function verifyToken() {
    const payload = await request("GET", "/user/tokens/verify");
    if (payload.result?.status !== "active") {
      throw new CloudflareApiError("Cloudflare API Token \u672A\u5904\u4E8E active \u72B6\u6001\u3002", { code: "token-inactive" });
    }
    return payload.result;
  }
  async function currentUserEmail() {
    const payload = await request("GET", "/user");
    const email = typeof payload.result?.email === "string" ? payload.result.email.trim() : "";
    if (email === "" || !email.includes("@")) {
      throw new CloudflareApiError(
        "\u65E0\u6CD5\u8BFB\u53D6\u5F53\u524D\u8D26\u53F7\u90AE\u7BB1\uFF08\u9700\u8981 User Details Read \u6743\u9650\uFF09\u3002\u8BF7\u7ED9 Cloudflare API Token \u589E\u52A0\u8BE5\u6743\u9650\u540E\u91CD\u8BD5\u3002",
        { code: "email-unavailable" }
      );
    }
    return email;
  }
  async function resolveZone(hostname) {
    const labels = hostname.split(".");
    for (let index = 0; index < labels.length - 1; index += 1) {
      const candidate = labels.slice(index).join(".");
      const zones = [];
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const payload = await request("GET", `/zones?name=${encodeURIComponent(candidate)}&per_page=${PAGE_SIZE}&page=${page}`);
        const items = Array.isArray(payload.result) ? payload.result : [];
        zones.push(...items);
        if (!hasNextPage(payload, items.length, page)) break;
      }
      const matches = zones.filter((item) => typeof item?.name === "string" && item.name.toLowerCase().replace(/\.$/, "") === candidate);
      if (matches.length === 0) continue;
      const active = matches.filter((item) => item.status === void 0 || item.status === "active");
      if (active.length === 0) {
        throw new CloudflareApiError(
          `\u57DF\u540D ${matches[0].name ?? candidate} \u5C1A\u672A\u5728 Cloudflare \u6FC0\u6D3B\uFF08\u5F53\u524D\u72B6\u6001\uFF1A${matches[0].status}\uFF09\u3002\u8BF7\u5148\u6309\u300A\u524D\u7F6E\u51C6\u5907\u624B\u518C\u300B\u5B8C\u6210 DNS \u63A5\u5165\u5E76\u7B49\u5F85 Active\u3002`,
          { code: "zone-inactive" }
        );
      }
      const unique = [...new Map(active.map((item) => [item.id, item])).values()];
      if (unique.length > 1) {
        throw new CloudflareApiError(
          `\u57DF\u540D ${candidate} \u5339\u914D\u5230\u591A\u4E2A Cloudflare Zone\uFF08${unique.map((item) => `${item.name ?? item.id}@${item.account?.id ?? "?"}`).join("\u3001")}\uFF09\u3002\u8BF7\u4F7F\u7528\u53EA\u5305\u542B\u76EE\u6807\u8D26\u53F7\u7684 API Token\u3002`,
          { code: "zone-ambiguous" }
        );
      }
      const zone = unique[0];
      if (typeof zone.id !== "string" || typeof zone.account?.id !== "string") {
        throw new CloudflareApiError("Cloudflare Zone \u54CD\u5E94\u7F3A\u5C11 zone.id \u6216 zone.account.id\u3002", { code: "invalid-response" });
      }
      return { zoneId: zone.id, zoneName: zone.name ?? candidate, accountId: zone.account.id };
    }
    throw new CloudflareApiError(
      `\u6CA1\u6709\u627E\u5230 ${hostname} \u6240\u5728\u7684 Cloudflare Zone\u3002\u8BF7\u786E\u8BA4\u57DF\u540D\u5DF2\u6258\u7BA1\u5728 Cloudflare\uFF0C\u4E14 Token \u5177\u6709 Zone Read \u6743\u9650\u3002`,
      { code: "zone-not-found" }
    );
  }
  async function listZones() {
    const zones = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request("GET", `/zones?status=active&per_page=${PAGE_SIZE}&page=${page}`);
      const items = Array.isArray(payload.result) ? payload.result : [];
      for (const zone of items) {
        if (typeof zone?.name === "string" && zone.name !== "") zones.push(zone);
      }
      if (!hasNextPage(payload, items.length, page)) break;
    }
    return zones;
  }
  async function getOrganization(accountId) {
    const payload = await request("GET", `/accounts/${encodeURIComponent(accountId)}/access/organizations`);
    const authDomain = typeof payload.result?.auth_domain === "string" ? payload.result.auth_domain.trim() : "";
    if (authDomain === "") {
      throw new CloudflareApiError(
        "Cloudflare \u8D26\u53F7\u8FD8\u6CA1\u6709\u8FD4\u56DE\u56E2\u961F\u57DF auth_domain\u3002\u8BF7\u5148\u5728 Zero Trust \u4E2D\u5B8C\u6210\u521D\u59CB\u5316\uFF0C\u5E76\u786E\u8BA4 Token \u5177\u6709 Access: Organizations, Identity Providers, and Groups Read \u6743\u9650\u3002",
        { code: "team-domain-unavailable" }
      );
    }
    return normalizeIssuer(authDomain);
  }
  async function findAccessApplication(accountId, hostname) {
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request(
        "GET",
        `/accounts/${encodeURIComponent(accountId)}/access/apps?domain=${encodeURIComponent(hostname)}&per_page=${PAGE_SIZE}&page=${page}`
      );
      const apps = Array.isArray(payload.result) ? payload.result : [];
      const found = apps.find((app) => coversHostname(app, hostname));
      if (found !== void 0) {
        if (found.type !== "self_hosted") {
          throw new CloudflareApiError(
            `\u5DF2\u627E\u5230 Access \u5E94\u7528 ${hostname}\uFF0C\u4F46\u5176\u7C7B\u578B\u4E3A ${String(found.type ?? "\u672A\u77E5")}\uFF0C\u4E0D\u662F self_hosted\u3002\u8BF7\u5728 Cloudflare \u63A7\u5236\u53F0\u79FB\u9664\u6216\u6539\u540D\u8BE5\u5E94\u7528\u540E\u91CD\u8BD5\u3002`,
            { code: "access-app-type-mismatch" }
          );
        }
        return found;
      }
      if (!hasNextPage(payload, apps.length, page)) return void 0;
    }
    return void 0;
  }
  async function listAccessApplications(accountId, hostname) {
    const found = [];
    const seen = /* @__PURE__ */ new Set();
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request(
        "GET",
        `/accounts/${encodeURIComponent(accountId)}/access/apps?domain=${encodeURIComponent(hostname)}&per_page=${PAGE_SIZE}&page=${page}`
      );
      const apps = Array.isArray(payload.result) ? payload.result : [];
      for (const app of apps) {
        if (!targetsHostname(app, hostname)) continue;
        const key = typeof app?.id === "string" ? `id:${app.id}` : void 0;
        if (key !== void 0) {
          if (seen.has(key)) continue;
          seen.add(key);
        }
        found.push(app);
      }
      if (!hasNextPage(payload, apps.length, page)) break;
    }
    return found;
  }
  async function createAccessApplication(accountId, hostname, include) {
    const payload = await request("POST", `/accounts/${encodeURIComponent(accountId)}/access/apps`, {
      name: `${displayName} ${hostname}`,
      domain: hostname,
      type: "self_hosted",
      session_duration: ACCESS_SESSION_DURATION,
      app_launcher_visible: false,
      http_only_cookie_attribute: true,
      policies: [{
        name: `${displayName} allow`,
        decision: "allow",
        precedence: 1,
        include
      }]
    });
    const app = payload.result;
    if (typeof app?.aud !== "string" || app.aud === "") {
      throw new CloudflareApiError("Cloudflare \u521B\u5EFA Access \u5E94\u7528\u540E\u6CA1\u6709\u8FD4\u56DE AUD\u3002", { code: "invalid-response" });
    }
    return app;
  }
  async function deleteAccessApplication(accountId, appId) {
    return request("DELETE", `/accounts/${encodeURIComponent(accountId)}/access/apps/${encodeURIComponent(appId)}`);
  }
  async function listAccessPolicies(accountId, appId) {
    const policies = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request(
        "GET",
        `/accounts/${encodeURIComponent(accountId)}/access/apps/${encodeURIComponent(appId)}/policies?per_page=${PAGE_SIZE}&page=${page}`
      );
      const items = Array.isArray(payload.result) ? payload.result : [];
      policies.push(...items);
      if (!hasNextPage(payload, items.length, page)) break;
    }
    return policies;
  }
  async function updateAccessPolicy(accountId, appId, policyId, body) {
    const payload = await request(
      "PUT",
      `/accounts/${encodeURIComponent(accountId)}/access/apps/${encodeURIComponent(appId)}/policies/${encodeURIComponent(policyId)}`,
      body
    );
    return payload.result;
  }
  async function findTunnel(accountId, tunnelName) {
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request(
        "GET",
        `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel?name=${encodeURIComponent(tunnelName)}&is_deleted=false&per_page=${PAGE_SIZE}&page=${page}`
      );
      const tunnels = Array.isArray(payload.result) ? payload.result : [];
      const found = tunnels.find((tunnel) => tunnel?.name === tunnelName);
      if (found !== void 0) {
        if (found.config_src !== "cloudflare") {
          throw new CloudflareApiError(
            `\u5DF2\u627E\u5230 Tunnel ${tunnelName}\uFF0C\u4F46\u5B83\u7531\u672C\u5730\u914D\u7F6E\u6587\u4EF6\u7BA1\u7406\uFF08config_src=${String(found.config_src ?? "\u672A\u77E5")}\uFF09\uFF0C\u65E0\u6CD5\u901A\u8FC7 API \u5199\u5165 ingress\u3002\u8BF7\u6539\u7528\u5176\u4ED6\u4E3B\u673A\u540D\u6216\u5148\u5728 Cloudflare \u8F6C\u6362\u8BE5 Tunnel\u3002`,
            { code: "tunnel-config-source-mismatch" }
          );
        }
        if (typeof found.id !== "string" || found.id.trim() === "") {
          throw new CloudflareApiError("Cloudflare \u8FD4\u56DE\u4E86\u7F3A\u5931\u6216\u65E0\u6548\u7684 Tunnel ID\u3002", { code: "invalid-response" });
        }
        return found;
      }
      if (!hasNextPage(payload, tunnels.length, page)) return void 0;
    }
    return void 0;
  }
  async function createTunnel(accountId, tunnelName) {
    const payload = await request("POST", `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel`, {
      name: tunnelName,
      config_src: "cloudflare"
    });
    const tunnel = payload.result;
    if (typeof tunnel?.id !== "string" || tunnel.id === "") {
      throw new CloudflareApiError("Cloudflare \u521B\u5EFA Tunnel \u540E\u6CA1\u6709\u8FD4\u56DE id\u3002", { code: "invalid-response" });
    }
    return tunnel;
  }
  async function getTunnelToken(accountId, tunnelId) {
    const payload = await request(
      "GET",
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/token`
    );
    const value = typeof payload.result === "string" ? payload.result.trim() : "";
    if (value === "") {
      throw new CloudflareApiError("Cloudflare \u6CA1\u6709\u8FD4\u56DE Tunnel Token\u3002", { code: "invalid-response" });
    }
    return value;
  }
  async function getTunnelConfiguration(accountId, tunnelId) {
    const payload = await request(
      "GET",
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`
    );
    const config = payload.result?.config;
    return config !== null && typeof config === "object" && !Array.isArray(config) ? config : void 0;
  }
  async function putTunnelConfiguration(accountId, tunnelId, config) {
    return request(
      "PUT",
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`,
      { config }
    );
  }
  async function listDnsRecords(zoneId, hostname) {
    const records = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request(
        "GET",
        `/zones/${encodeURIComponent(zoneId)}/dns_records?name=${encodeURIComponent(hostname)}&per_page=${PAGE_SIZE}&page=${page}`
      );
      const items = Array.isArray(payload.result) ? payload.result : [];
      records.push(...items);
      if (!hasNextPage(payload, items.length, page)) break;
    }
    return records;
  }
  async function createDnsRecord(zoneId, hostname, target) {
    const payload = await request("POST", `/zones/${encodeURIComponent(zoneId)}/dns_records`, {
      type: "CNAME",
      name: hostname,
      content: target,
      proxied: true,
      ttl: 1
    });
    return payload.result;
  }
  async function patchDnsRecord(zoneId, recordId, patch) {
    const payload = await request(
      "PATCH",
      `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
      patch
    );
    return payload.result;
  }
  async function deleteDnsRecord(zoneId, recordId) {
    return request(
      "DELETE",
      `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`
    );
  }
  return {
    request,
    verifyToken,
    currentUserEmail,
    resolveZone,
    listZones,
    getOrganization,
    findAccessApplication,
    listAccessApplications,
    createAccessApplication,
    deleteAccessApplication,
    listAccessPolicies,
    updateAccessPolicy,
    findTunnel,
    createTunnel,
    getTunnelToken,
    getTunnelConfiguration,
    putTunnelConfiguration,
    listDnsRecords,
    createDnsRecord,
    patchDnsRecord,
    deleteDnsRecord
  };
}
function waitForRetry(ms, signal) {
  if (signal === void 0) return new Promise((resolve2) => setTimeout(resolve2, ms));
  return new Promise((resolve2, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve2();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
function normalizeHostnameCandidate(value) {
  const trimmed = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (trimmed === "" || trimmed.includes("\\")) return "";
  if (trimmed.includes("://")) {
    try {
      const url = new URL(trimmed);
      if (url.protocol !== "http:" && url.protocol !== "https:") return "";
      if (url.port !== "" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") return "";
      const alternate = new URL(trimmed.replace(/^[a-z][a-z0-9+.-]*:/i, url.protocol === "https:" ? "http:" : "https:"));
      if (alternate.port !== "") return "";
      if (url.pathname !== "/" && url.pathname !== "") return "";
      return url.hostname.toLowerCase().replace(/\.$/, "");
    } catch {
      return "";
    }
  }
  if (/[:?#]/.test(trimmed)) return "";
  return trimmed.replace(/\/+$/, "").replace(/\.$/, "");
}
function coversHostname(app, hostname) {
  const candidates = [];
  if (typeof app?.domain === "string") candidates.push(app.domain);
  if (Array.isArray(app?.destinations)) {
    for (const destination of app.destinations) {
      if (destination?.type === "public" && typeof destination.uri === "string") candidates.push(destination.uri);
    }
  }
  return candidates.some((value) => normalizeHostnameCandidate(value) === hostname);
}
function targetsHostname(app, hostname) {
  if (coversHostname(app, hostname)) return true;
  if (Array.isArray(app?.destinations)) {
    for (const destination of app.destinations) {
      if (destination?.type !== "public" || typeof destination.uri !== "string") continue;
      const parsed = parsePublicDestination(destination.uri);
      if (parsed !== void 0 && parsed.hostname === hostname) return true;
    }
  }
  if (typeof app?.domain === "string") {
    const parsed = parsePublicDestination(app.domain);
    if (parsed !== void 0 && parsed.hostname === hostname) return true;
  }
  return false;
}
function parsePublicDestination(uri) {
  if (typeof uri !== "string") return void 0;
  const trimmed = uri.trim().toLowerCase();
  if (trimmed === "" || trimmed.includes("\\")) return void 0;
  if (trimmed.includes("://")) {
    try {
      const url = new URL(trimmed);
      if (url.protocol !== "http:" && url.protocol !== "https:") return void 0;
      if (url.port !== "" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") return void 0;
      const alternate = new URL(trimmed.replace(/^[a-z][a-z0-9+.-]*:/i, url.protocol === "https:" ? "http:" : "https:"));
      if (alternate.port !== "") return void 0;
      const hostname2 = url.hostname.toLowerCase().replace(/\.$/, "");
      if (hostname2 === "") return void 0;
      return { hostname: hostname2, path: url.pathname };
    } catch {
      return void 0;
    }
  }
  if (/[:?#]/.test(trimmed)) return void 0;
  const slash = trimmed.indexOf("/");
  const rawHostname = slash === -1 ? trimmed : trimmed.slice(0, slash);
  const path = slash === -1 ? "/" : `/${trimmed.slice(slash + 1)}`;
  if (rawHostname === "" || /\s/.test(rawHostname) || rawHostname.includes("@")) return void 0;
  if (rawHostname.startsWith(".") || rawHostname.includes("..") || /[^a-z0-9.-]/.test(rawHostname)) return void 0;
  const hostname = rawHostname.replace(/\.+$/, "");
  if (hostname === "") return void 0;
  return { hostname, path };
}
function tunnelNameFor() {
  return SHARED_TUNNEL_NAME;
}
async function resolveSharedTunnel(api, accountId) {
  const names = [SHARED_TUNNEL_NAME, ...LEGACY_SHARED_TUNNEL_NAMES];
  const settled = await Promise.allSettled(names.map((name2) => api.findTunnel(accountId, name2)));
  const rejected = settled.filter((entry) => entry.status === "rejected");
  const aborted = rejected.find((entry) => entry.reason instanceof CloudflareApiError && entry.reason.code === "aborted");
  if (aborted !== void 0) throw aborted.reason;
  if (rejected.length > 0) throw rejected[0].reason;
  const found = names.map((name2, index) => ({ name: name2, tunnel: settled[index].value })).filter((entry) => entry.tunnel !== void 0);
  if (found.length > 1) {
    throw new CloudflareApiError(
      `\u68C0\u6D4B\u5230\u591A\u4E2A EasyDSH \u5171\u4EAB Tunnel\uFF08${found.map((entry) => entry.name).join("\u3001")}\uFF09\u3002\u4E3A\u907F\u514D\u5199\u9519 Tunnel \u6216\u6F0F\u6E05\u7406\uFF0C\u672C\u6B21\u672A\u4FEE\u6539\u4EFB\u4F55 Cloudflare \u8D44\u6E90\uFF1B\u8BF7\u5728 Cloudflare \u63A7\u5236\u53F0\u786E\u8BA4\u5E76\u53EA\u4FDD\u7559\u4E00\u4E2A\u5171\u4EAB Tunnel \u540E\u91CD\u8BD5\u3002`,
      { code: "shared-tunnel-ambiguous" }
    );
  }
  return found[0];
}
function withPublishedApplication(current, hostname, service) {
  const config = current !== null && typeof current === "object" && !Array.isArray(current) ? current : {};
  const ingress = Array.isArray(config.ingress) ? config.ingress : [];
  const target = hostname.trim().toLowerCase().replace(/\.$/, "");
  const ruleHostname = (rule2) => typeof rule2?.hostname === "string" ? rule2.hostname.trim().toLowerCase().replace(/\.$/, "") : "";
  const hasPath = (rule2) => typeof rule2?.path === "string" && rule2.path !== "";
  const isTargetRule = (rule2) => ruleHostname(rule2) === target && !hasPath(rule2);
  const isCatchAll = (rule2) => (rule2?.hostname === void 0 || rule2?.hostname === null || rule2?.hostname === "") && !hasPath(rule2);
  const previous = ingress.find(isTargetRule);
  const rest = ingress.filter((rule2) => !isTargetRule(rule2) && !isCatchAll(rule2));
  const catchAlls = ingress.filter(isCatchAll);
  const catchAll = catchAlls.length > 0 ? catchAlls[catchAlls.length - 1] : { service: "http_status:404" };
  const rule = {
    ...previous !== null && typeof previous === "object" ? previous : {},
    hostname: target,
    service,
    originRequest: previous?.originRequest !== null && typeof previous?.originRequest === "object" && !Array.isArray(previous?.originRequest) ? previous.originRequest : {}
  };
  const wildcardIndex = rest.findIndex((item) => typeof item?.hostname === "string" && item.hostname.includes("*"));
  const ordered = wildcardIndex === -1 ? [...rest, rule] : [...rest.slice(0, wildcardIndex), rule, ...rest.slice(wildcardIndex)];
  return { ...config, ingress: [...ordered, catchAll] };
}
async function syncCloudflareIngress({
  token,
  hostname,
  service,
  fetchImpl = globalThis.fetch,
  apiBase = DEFAULT_CLOUDFLARE_API_BASE,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal
}) {
  const host = normalizePublicHostname(hostname);
  if (typeof service !== "string" || service.trim() === "") {
    throw new CloudflareApiError("\u65E0\u6CD5\u8BFB\u53D6 EasyDSH \u7684\u76D1\u542C\u5730\u5740\u3002", { code: "service-unavailable" });
  }
  const normalizedToken = normalizeCloudflareApiToken(token);
  const budget = createBudget(INGRESS_SYNC_TIMEOUT_MS, signal);
  const api = createCloudflareClient({ token: normalizedToken, fetchImpl, apiBase, timeoutMs, signal: budget.effectiveSignal });
  return withCloudflareQueue(async () => {
    const zone = await api.resolveZone(host);
    const shared = await resolveSharedTunnel(api, zone.accountId);
    const tunnel = shared?.tunnel;
    if (tunnel === void 0) return "missing";
    return updateTunnelConfiguration({
      api,
      accountId: zone.accountId,
      tunnelId: tunnel.id,
      budget,
      buildNext: (current) => {
        const ingress = Array.isArray(current?.ingress) ? current.ingress : [];
        const published = ingress.find((rule) => typeof rule?.hostname === "string" && rule.hostname.trim().toLowerCase().replace(/\.$/, "") === host && !(typeof rule?.path === "string" && rule.path !== ""));
        if (published?.service === service) return void 0;
        return withPublishedApplication(current, host, service);
      }
    });
  });
}

// src/cloudflared.js
import { performance } from "node:perf_hooks";

// src/cloudflared-env.js
function buildChildEnv(ambient = process.env, { token } = {}) {
  const env = { ...ambient };
  for (const key of Object.keys(env)) {
    if (/^(?:TUNNEL_|CLOUDFLARE_)/i.test(key)) env[key] = void 0;
  }
  env.TUNNEL_LOGLEVEL = "info";
  if (token !== void 0) env.TUNNEL_TOKEN = token;
  return env;
}

// src/cloudflared.js
var MAX_BACKOFF_MS = 3e4;
var OUTPUT_RING_BYTES = 8 * 1024;
var CONNECTED_PATTERN = /Registered tunnel connection/i;
function defaultClock() {
  return performance.now();
}
function defaultSetTimer(fn, ms) {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return timer;
}
function defaultClearTimer(timer) {
  if (timer !== void 0 && timer !== null) clearTimeout(timer);
}
function buildInvocation({ executable, token }) {
  if (typeof token !== "string" || token === "") throw new Error("\u7F3A\u5C11 tunnel token");
  return {
    argv: [executable, "tunnel", "--no-autoupdate", "run"],
    env: { TUNNEL_TOKEN: token }
  };
}
var CLOUDFLARED_FALLBACK_PATHS = ["/opt/homebrew/bin/cloudflared", "/usr/local/bin/cloudflared"];
async function resolveCloudflaredExecutable(subprocess) {
  let firstError;
  for (const candidate of ["cloudflared", ...CLOUDFLARED_FALLBACK_PATHS]) {
    try {
      return await subprocess.resolveExecutable(candidate);
    } catch (error) {
      if (firstError === void 0) firstError = error;
    }
  }
  throw firstError;
}
var CloudflaredSupervisor = class {
  #subprocess;
  #logger;
  #token;
  #cwd;
  #clock;
  #setTimer;
  #clearTimer;
  #retryTimer;
  #record;
  #stopped = false;
  #started = false;
  #restarts = 0;
  #connected = false;
  constructor({
    subprocess,
    logger,
    token,
    cwd = process.cwd(),
    clock = defaultClock,
    setTimer = defaultSetTimer,
    clearTimer = defaultClearTimer
  }) {
    this.#subprocess = subprocess;
    this.#logger = logger;
    this.#token = token;
    this.#cwd = cwd;
    this.#clock = clock;
    this.#setTimer = setTimer;
    this.#clearTimer = clearTimer;
  }
  /** Begin supervising cloudflared. Never throws to the caller; failures retry with backoff. */
  start() {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    void this.#spawnLoop().catch((error) => {
      if (this.#stopped) return;
      this.#logger?.warn?.(`easydsh: cloudflared \u76D1\u7763\u5FAA\u73AF\u5F02\u5E38\uFF08${errorMessage(error)}\uFF09`);
      this.#backoff();
    });
  }
  /**
   * Stop supervising and terminate the child. Concurrent callers share the
   * same stop operation; a subsequent stop() retries a lingering child.
   */
  stop() {
    if (this.#stopPromise !== void 0) return this.#stopPromise;
    this.#stopped = true;
    this.#stopPromise = this.#doStop();
    return this.#stopPromise;
  }
  #stopPromise;
  async #doStop() {
    this.#clearRetryTimer();
    const record = this.#record;
    if (record === void 0 || record.exited) return;
    try {
      await this.#terminateRecord(record);
    } catch (error) {
      this.#logger?.warn?.(`easydsh: \u7EC8\u6B62 cloudflared \u5931\u8D25\uFF08${errorMessage(error)}\uFF09`);
    }
    if (this.#record !== void 0 && !this.#record.exited) {
      this.#stopPromise = void 0;
      this.#logger?.warn?.("easydsh: cloudflared \u672A\u5728\u671F\u9650\u5185\u9000\u51FA");
    }
  }
  #clearRetryTimer() {
    if (this.#retryTimer !== void 0) {
      this.#clearTimer(this.#retryTimer);
      this.#retryTimer = void 0;
    }
  }
  #registerHandle(handle) {
    const record = {
      handle,
      startedAt: this.#clock(),
      exited: false,
      terminationPromise: void 0,
      exitResolve: void 0
    };
    record.exitPromise = new Promise((resolve2) => {
      record.exitResolve = resolve2;
    });
    this.#record = record;
    Promise.resolve(handle.done).then(
      (outcome) => {
        this.#confirmExit(record, { outcome });
      },
      (error) => {
        this.#confirmExit(record, { error });
      }
    ).catch((error) => {
      this.#logger?.warn?.(`easydsh: cloudflared \u9000\u51FA\u786E\u8BA4\u5904\u7406\u5F02\u5E38\uFF08${errorMessage(error)}\uFF09`);
    });
    return record;
  }
  #confirmExit(record, info) {
    if (record.exited) return;
    record.exited = true;
    record.exitResolve?.(true);
    if (this.#record === record) this.#record = void 0;
    if (this.#stopped) return;
    if (this.#clock() - record.startedAt >= 6e4) this.#restarts = 0;
    this.#connected = false;
    if (info.error !== void 0) {
      this.#logger?.warn?.(`easydsh: cloudflared \u8FDB\u7A0B\u5931\u8D25\uFF08${errorMessage(info.error)}\uFF09`);
    } else {
      const outcome = info.outcome ?? {};
      this.#logger?.warn?.(`easydsh: cloudflared \u9000\u51FA\uFF08code=${outcome.exitCode} signal=${outcome.signal}\uFF09`);
    }
    this.#backoff();
  }
  async #waitRecordDone(record, timeoutMs) {
    if (record.exited) return true;
    return await new Promise((resolve2) => {
      let settled = false;
      const timer = this.#setTimer(() => {
        if (settled) return;
        settled = true;
        resolve2(false);
      }, timeoutMs);
      record.exitPromise.then(() => {
        if (settled) return;
        settled = true;
        this.#clearTimer(timer);
        resolve2(true);
      });
    });
  }
  async #waitRecordExit(record, timeoutMs) {
    const deadline = this.#clock() + timeoutMs;
    const remaining = () => Math.max(0, deadline - this.#clock());
    if (record.exited) return true;
    if (typeof record.handle.waitForExit !== "function") {
      return await this.#waitRecordDone(record, remaining());
    }
    let probe = false;
    try {
      probe = await record.handle.waitForExit(AbortSignal.timeout(timeoutMs));
    } catch {
      if (record.exited) return true;
      return await this.#waitRecordDone(record, remaining());
    }
    if (record.exited) return true;
    if (!probe) return false;
    return await this.#waitRecordDone(record, remaining());
  }
  #terminateRecord(record) {
    if (record.exited) return Promise.resolve(true);
    if (record.terminationPromise !== void 0) return record.terminationPromise;
    const promise = this.#doTerminateRecord(record).finally(() => {
      if (record.terminationPromise === promise) record.terminationPromise = void 0;
    });
    record.terminationPromise = promise;
    return promise;
  }
  async #doTerminateRecord(record) {
    if (record.exited) return true;
    try {
      record.handle.terminate();
    } catch (error) {
      this.#logger?.warn?.(`easydsh: \u7EC8\u6B62 cloudflared \u5931\u8D25\uFF08${errorMessage(error)}\uFF09`);
    }
    let exited = await this.#waitRecordExit(record, 6e3);
    if (exited || record.exited) return true;
    try {
      record.handle.terminate();
    } catch (error) {
      this.#logger?.warn?.(`easydsh: \u518D\u6B21\u7EC8\u6B62 cloudflared \u5931\u8D25\uFF08${errorMessage(error)}\uFF09`);
    }
    exited = await this.#waitRecordExit(record, 3e3);
    if (exited || record.exited) return true;
    let signaled = false;
    if (typeof record.handle.kill === "function") {
      try {
        record.handle.kill("SIGKILL");
        signaled = true;
      } catch (error) {
        if (error?.code !== "ESRCH") {
          this.#logger?.warn?.(`easydsh: SIGKILL \u7EC8\u6B62 cloudflared \u5931\u8D25\uFF08${errorMessage(error)}\uFF09`);
        }
      }
    }
    exited = await this.#waitRecordExit(record, signaled ? 2e3 : 500);
    return exited || record.exited;
  }
  async #spawnLoop() {
    if (this.#stopped || this.#record !== void 0) return;
    await this.#runSpawnLoop();
  }
  async #runSpawnLoop() {
    if (this.#stopped || this.#record !== void 0) return;
    let executable;
    try {
      executable = await resolveCloudflaredExecutable(this.#subprocess);
    } catch (error) {
      if (this.#stopped) return;
      this.#logger?.warn?.("easydsh: \u627E\u4E0D\u5230\u53EF\u6267\u884C\u7684 cloudflared", error);
      this.#backoff();
      return;
    }
    if (this.#stopped) return;
    let invocation;
    try {
      invocation = buildInvocation({ executable, token: this.#token });
    } catch (error) {
      this.#logger?.warn?.(`easydsh: cloudflared \u53C2\u6570\u65E0\u6548\uFF08${errorMessage(error)}\uFF09`);
      return;
    }
    let childEnv;
    try {
      childEnv = buildChildEnv(process.env, { token: invocation.env.TUNNEL_TOKEN });
    } catch (error) {
      this.#logger?.warn?.(`easydsh: cloudflared \u73AF\u5883\u51C6\u5907\u5931\u8D25\uFF08${errorMessage(error)}\uFF09`);
      return;
    }
    if (this.#stopped) return;
    let handle;
    try {
      handle = this.#subprocess.spawn({
        argv: invocation.argv,
        cwd: this.#cwd,
        stdio: { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
        graceMs: 5e3,
        env: childEnv
      });
    } catch (error) {
      if (this.#stopped) return;
      this.#logger?.warn?.(`easydsh: cloudflared \u542F\u52A8\u5931\u8D25\uFF08${errorMessage(error)}\uFF09`);
      this.#backoff();
      return;
    }
    const record = this.#registerHandle(handle);
    this.#connected = false;
    this.#watch(record);
    if (this.#stopped) {
      void this.#terminateRecord(record).catch(() => {
      });
    }
  }
  #watch(record) {
    const { handle } = record;
    const consume = (stream) => {
      if (stream === void 0 || stream === null) return;
      let ring = "";
      stream.on("data", (chunk) => {
        if (this.#stopped || this.#record !== record || record.exited || this.#connected) return;
        ring = (ring + chunk.toString("utf8")).slice(-OUTPUT_RING_BYTES);
        if (CONNECTED_PATTERN.test(ring)) {
          this.#connected = true;
          ring = "";
          this.#logger?.info?.("easydsh: cloudflared \u5DF2\u8FDE\u63A5 Cloudflare \u8FB9\u7F18");
        }
      });
      stream.on("error", (error) => {
        this.#logger?.warn?.(`easydsh: cloudflared \u8F93\u51FA\u6D41\u9519\u8BEF\uFF08${errorMessage(error)}\uFF09`);
      });
    };
    consume(handle.stdout);
    consume(handle.stderr);
  }
  #backoff() {
    if (this.#stopped || this.#record !== void 0) return;
    const base = Math.min(1e3 * 2 ** Math.min(this.#restarts, 5), MAX_BACKOFF_MS);
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    this.#restarts += 1;
    this.#clearRetryTimer();
    this.#retryTimer = this.#setTimer(() => {
      this.#retryTimer = void 0;
      void this.#spawnLoop().catch((error) => {
        if (this.#stopped) return;
        this.#logger?.warn?.(`easydsh: cloudflared \u76D1\u7763\u5FAA\u73AF\u5F02\u5E38\uFF08${errorMessage(error)}\uFF09`);
        this.#backoff();
      });
    }, delay);
  }
};

// src/peers.js
var MAX_TIMER_MS = 2 ** 31 - 1;
var PeerStore = class {
  #createPeer;
  #maxPeers;
  #clockSkewMs;
  #logger;
  #now;
  #byKey = /* @__PURE__ */ new Map();
  #owned = /* @__PURE__ */ new Map();
  #disposed = false;
  /**
   * @param options - peer factory (typically `ctx.connection.createPeer`), cap and clock.
   */
  constructor({ createPeer, maxPeers = 64, clockSkewMs = 0, logger, now = Date.now }) {
    this.#createPeer = createPeer;
    this.#maxPeers = maxPeers;
    this.#clockSkewMs = clockSkewMs;
    this.#logger = logger;
    this.#now = now;
  }
  /** Number of cached login sessions. */
  get size() {
    return this.#byKey.size;
  }
  /**
   * @param peerId - DSH Peer id.
   * @returns whether this store created and still owns the Peer.
   */
  isOwned(peerId) {
    return this.#owned.has(peerId);
  }
  /**
   * Reuse the Peer for this Access login or create one.
   * @param claims - verified JWT payload (exp in seconds).
   * @param key - stable login key derived from the verified claims.
   */
  acquire(claims, key) {
    if (this.#disposed) return void 0;
    if (typeof claims?.exp !== "number" || !Number.isFinite(claims.exp)) return void 0;
    const nowMs = this.#now();
    const expMs = claims.exp * 1e3 + this.#clockSkewMs;
    if (nowMs >= expMs) return void 0;
    const existing = this.#byKey.get(key);
    if (existing !== void 0) {
      if (!existing.peer.signal.aborted && existing.expMs > nowMs) return existing.peer;
      this.#release(existing, true);
    }
    if (this.#byKey.size >= this.#maxPeers) {
      let oldest;
      let oldestIdle;
      for (const entry2 of this.#byKey.values()) {
        if (oldest === void 0 || entry2.expMs < oldest.expMs) oldest = entry2;
        if (entry2.sockets.size === 0 && (oldestIdle === void 0 || entry2.expMs < oldestIdle.expMs)) oldestIdle = entry2;
      }
      const victim = oldestIdle ?? oldest;
      if (victim !== void 0) this.#release(victim, true);
    }
    let peer;
    try {
      peer = this.#createPeer();
    } catch (error) {
      this.#logger?.warn?.("easydsh: \u521B\u5EFA DSH Peer \u5931\u8D25", error);
      return void 0;
    }
    if (peer?.signal?.aborted) {
      try {
        const pending = peer.dispose();
        Promise.resolve(pending).catch((error) => {
          this.#logger?.warn?.("easydsh: \u91CA\u653E DSH Peer \u5931\u8D25", error);
        });
      } catch (error) {
        this.#logger?.warn?.("easydsh: \u91CA\u653E DSH Peer \u5931\u8D25", error);
      }
      return void 0;
    }
    const entry = { key, peer, expMs, sockets: /* @__PURE__ */ new Set(), timer: void 0, removed: false };
    this.#byKey.set(key, entry);
    this.#owned.set(peer.id, entry);
    peer.signal.addEventListener("abort", () => {
      if (!entry.removed) this.#release(entry, false);
    }, { once: true });
    this.#arm(entry);
    if (entry.removed) return void 0;
    return peer;
  }
  /**
   * Remember an admitted upgrade socket so it can be destroyed with its login.
   * @param peerId - admitted Peer id.
   * @param socket - upgraded transport.
   * @returns whether an owned Peer now tracks the live socket.
   */
  attachSocket(peerId, socket) {
    if (this.#disposed) return false;
    const entry = this.#owned.get(peerId);
    if (entry === void 0) return false;
    if (socket.destroyed) return false;
    entry.sockets.add(socket);
    socket.once("close", () => {
      entry.sockets.delete(socket);
    });
    return true;
  }
  /** Release every cached Peer, socket and timer. */
  dispose() {
    this.#disposed = true;
    for (const entry of [...this.#owned.values()]) this.#release(entry, true);
    this.#byKey.clear();
    this.#owned.clear();
  }
  #arm(entry) {
    if (entry.removed) return;
    const delay = entry.expMs - this.#now();
    if (delay <= 0) {
      this.#release(entry, true);
      return;
    }
    entry.timer = setTimeout(() => {
      entry.timer = void 0;
      if (entry.removed) return;
      if (this.#now() >= entry.expMs) this.#release(entry, true);
      else this.#arm(entry);
    }, Math.min(delay, MAX_TIMER_MS));
    entry.timer.unref?.();
  }
  #release(entry, disposePeer) {
    if (entry.removed) return;
    entry.removed = true;
    if (entry.timer !== void 0) {
      clearTimeout(entry.timer);
      entry.timer = void 0;
    }
    if (this.#byKey.get(entry.key) === entry) this.#byKey.delete(entry.key);
    if (this.#owned.get(entry.peer.id) === entry) this.#owned.delete(entry.peer.id);
    if (disposePeer) {
      try {
        const pending = entry.peer.dispose();
        Promise.resolve(pending).catch((error) => {
          this.#logger?.warn?.("easydsh: \u91CA\u653E DSH Peer \u5931\u8D25", error);
        });
      } catch (error) {
        this.#logger?.warn?.("easydsh: \u91CA\u653E DSH Peer \u5931\u8D25", error);
      }
    }
    for (const socket of entry.sockets) {
      try {
        socket.destroy();
      } catch (error) {
        this.#logger?.warn?.("easydsh: \u5173\u95ED WebSocket \u5931\u8D25", error);
      }
    }
    entry.sockets.clear();
  }
};

// src/trust-probe.js
import http from "node:http";
import https from "node:https";
function classifyProbeStatus(status) {
  if (status === 401) return "trusted";
  if (status === 403) return "untrusted";
  return "unknown";
}
function probeOnce(origin, hostname, timeoutMs, signal) {
  return new Promise((resolve2) => {
    let settled = false;
    let req;
    const onAbort = () => {
      finish(0);
      req?.destroy();
    };
    const finish = (status) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve2(status);
    };
    if (signal?.aborted) {
      finish(0);
      return;
    }
    let url;
    try {
      url = new URL(origin);
    } catch {
      finish(0);
      return;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      finish(0);
      return;
    }
    const transport = url.protocol === "https:" ? https : http;
    try {
      req = transport.request(url, {
        method: "GET",
        // Probe the local listener directly: never route this through an ambient
        // HTTP(S)_PROXY agent, which would also rewrite/validate the Host header.
        agent: false,
        headers: { host: hostname, connection: "close" },
        timeout: timeoutMs
      }, (res) => {
        res.resume();
        finish(res.statusCode ?? 0);
      });
    } catch {
      finish(0);
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    req.on("timeout", () => {
      finish(0);
      req.destroy();
    });
    req.on("error", () => {
      finish(0);
    });
    req.on("close", () => {
      finish(0);
    });
    try {
      req.end();
    } catch {
      finish(0);
    }
  });
}
function wait(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve2) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve2();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}
async function probeTrustedHost(origin, hostname, { timeoutMs = 2e3, retries = 5, retryDelayMs = 200, signal } = {}) {
  let status = 0;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (signal?.aborted) return { verdict: "unknown", status };
    status = await probeOnce(origin, hostname, timeoutMs, signal);
    if (signal?.aborted) return { verdict: "unknown", status };
    const verdict = classifyProbeStatus(status);
    if (verdict !== "unknown") return { verdict, status };
    if (attempt < retries) await wait(retryDelayMs, signal);
  }
  return { verdict: "unknown", status };
}

// src/index.js
var Config = Schema.object({
  enabled: Schema.boolean().default(false).description("\u662F\u5426\u542F\u7528 Cloudflare Access \u8FDC\u7A0B\u8BBF\u95EE\uFF1B\u9ED8\u8BA4\u5173\u95ED\uFF0C\u5173\u95ED\u65F6\u4E0D\u6CE8\u518C\u4EFB\u4F55\u4E1C\u897F\u4E5F\u4E0D\u542F\u52A8 cloudflared\u3002"),
  publicHostname: Schema.string().default("").description("\u516C\u7F51\u4E3B\u673A\u540D\uFF0C\u5982 dsh.example.com\uFF1B\u4E5F\u53EF\u7C98\u8D34 https://dsh.example.com \u8FD9\u6837\u7684\u5B8C\u6574\u7F51\u5740\uFF0C\u4F1A\u81EA\u52A8\u53D6\u4E3B\u673A\u540D\u3002"),
  teamDomain: Schema.string().default("").description("Cloudflare Zero Trust \u56E2\u961F\u57DF\uFF0C\u5982 your-team.cloudflareaccess.com\uFF1B\u4E5F\u53EF\u53EA\u586B\u56E2\u961F\u540D your-team\u3002"),
  audience: Schema.string().default("").description("Access \u5E94\u7528\u7684 Application Audience (AUD) Tag\u3002"),
  allowedIdentities: Schema.array(String).default([]).description("\u53EF\u9009\uFF1A\u672C\u5730 JWT \u4E8C\u6B21\u8FC7\u6EE4\u5141\u8BB8\u7684\u8EAB\u4EFD\uFF08\u5B8C\u6574\u90AE\u7BB1\u3001@\u57DF\u540D\u6216 sub:<subject>\uFF09\uFF1B\u7559\u7A7A\u65F6\u63A5\u53D7\u8BE5 Access \u5E94\u7528\u5141\u8BB8\u7684\u5168\u90E8\u767B\u5F55\u7528\u6237\u3002\u4E00\u952E\u6258\u7BA1 Access \u7B56\u7565\u4EC5\u652F\u6301\u5B8C\u6574\u90AE\u7BB1\u548C @\u57DF\u540D\uFF0C\u5305\u542B sub: \u9879\u4F1A\u4EE5 unsupported-identity \u62D2\u7EDD\uFF1B\u4F7F\u7528 sub: \u65F6\u987B\u5DF2\u6709 Access \u5E94\u7528\u4E14\u5176 Access \u7B56\u7565\u5DF2\u5148\u653E\u884C\u8BE5\u8EAB\u4EFD\u3002"),
  clockSkewSeconds: Schema.number().default(30).description("JWT \u7684 exp / nbf / iat \u5141\u8BB8\u7684\u65F6\u949F\u504F\u5DEE\uFF080\u2013120 \u79D2\uFF09\u3002"),
  credentialRevision: Schema.string().default("").description("\u5185\u90E8\u5B57\u6BB5\uFF1A\u8BBE\u7F6E\u9875\u4FDD\u5B58/\u6E05\u9664 Tunnel Token \u65F6\u66F4\u65B0\u4EE5\u89E6\u53D1\u63D2\u4EF6\u91CD\u8F7D\uFF1B\u8BF7\u52FF\u624B\u6539\u3002"),
  managedAccessAppId: Schema.string().default("").description("\u5185\u90E8\u5B57\u6BB5\uFF1A\u8BB0\u5F55\u672C\u63D2\u4EF6\u521B\u5EFA\u6216\u63A5\u7BA1\u7684 Cloudflare Access \u5E94\u7528 ID\uFF0C\u6E05\u7406\u65F6\u7528\u4E8E\u8BC1\u660E\u5F52\u5C5E\uFF1B\u8BF7\u52FF\u624B\u6539\u3002"),
  managedTrustedHosts: Schema.array(String).default([]).description("\u5185\u90E8\u5B57\u6BB5\uFF1A\u8BB0\u5F55\u672C\u63D2\u4EF6\u81EA\u52A8\u52A0\u5165 connection.trustedHosts \u7684\u88F8\u4E3B\u673A\u540D\uFF0C\u505C\u7528/\u6362\u57DF\u540D\u65F6\u7528\u4E8E\u5B89\u5168\u6E05\u7406\uFF1B\u8BF7\u52FF\u624B\u6539\u3002")
});
var name = "easydsh";
var inject = ["connection", "connection.authentication", "webServer", "subprocess", "credentials"];
function headerValues(headers, name2) {
  if (headers === null || headers === void 0) return [];
  if (typeof headers.get === "function") {
    const value2 = headers.get(name2);
    return typeof value2 === "string" ? [value2] : [];
  }
  let value = headers[name2] ?? headers[name2.toLowerCase()];
  if (value === void 0) {
    const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name2.toLowerCase());
    if (key !== void 0) value = headers[key];
  }
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}
function appendSetCookie(response, cookie) {
  if (response.headersSent || response.writableEnded) return;
  const existing = typeof response.getHeader === "function" ? response.getHeader("set-cookie") : void 0;
  const next = existing === void 0 ? cookie : [...(Array.isArray(existing) ? existing : [existing]).map((item) => String(item)), cookie];
  if (typeof response.setHeader === "function") response.setHeader("set-cookie", next);
}
var MAX_COOKIE_TOKENS = 3;
function candidateTokens(headers) {
  const assertion = headerValues(headers, "cf-access-jwt-assertion")[0];
  if (typeof assertion === "string" && assertion.trim() !== "") return [assertion.trim()];
  const tokens = [];
  for (const cookie of headerValues(headers, "cookie")) {
    for (const part of cookie.split(";")) {
      if (tokens.length >= MAX_COOKIE_TOKENS) return tokens;
      const eq = part.indexOf("=");
      if (eq === -1 || part.slice(0, eq).trim() !== "CF_Authorization") continue;
      const raw = part.slice(eq + 1).trim();
      if (raw === "") continue;
      let value = raw;
      try {
        value = decodeURIComponent(raw);
      } catch {
        value = raw;
      }
      if (value !== "" && !tokens.includes(value)) tokens.push(value);
    }
  }
  return tokens;
}
function verifyRequestAccess(request, { config, jwks, logger }, accept = (claims) => claims) {
  for (const token of candidateTokens(request.headers)) {
    try {
      const result = verifyAccessJwt(token, {
        issuer: config.issuer,
        audience: config.audience,
        clockSkewSeconds: config.clockSkewSeconds,
        keys: jwks.keys
      });
      if (!result.ok) {
        if (result.unknownKid === true) jwks.maybeRefresh();
        continue;
      }
      if (!isIdentityAllowed(result.claims, config.allowedIdentities)) continue;
      const accepted = accept(result.claims);
      if (accepted !== void 0) return accepted;
    } catch (error) {
      logger?.warn?.("easydsh: \u5355\u4E2A\u9274\u6743\u5019\u9009\u5F02\u5E38\uFF0C\u7EE7\u7EED\u5C1D\u8BD5\u540E\u7EED\u5019\u9009", error);
    }
  }
  return void 0;
}
function authenticateRequest(request, { config, jwks, peers, logger }) {
  return verifyRequestAccess(request, { config, jwks, logger }, (claims) => {
    const key = JSON.stringify([config.issuer, config.audience, claims.sub, claims.iat ?? 0, claims.exp]);
    return peers.acquire(claims, key);
  });
}
async function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig);
  if (config === void 0) return;
  const logger = ctx.logger;
  if (ctx.webServer.protocol !== "http:") {
    throw new Error("easydsh: \u4EC5\u652F\u6301 DSH webServer \u7684\u660E\u6587\u56DE\u73AF HTTP \u76D1\u542C\uFF1B\u8BF7\u79FB\u9664 DSH \u7684 --tls-cert/--tls-key\uFF0C\u7531 Cloudflare \u8FB9\u7F18\u7EC8\u6B62 TLS");
  }
  const origin = ctx.webServer.getOrigin();
  let originHostname;
  try {
    originHostname = new URL(origin).hostname.toLowerCase();
  } catch {
    throw new Error("easydsh: webServer.getOrigin() \u8FD4\u56DE\u4E86\u65E0\u6548\u5730\u5740");
  }
  if (!isLoopbackHostname(originHostname)) {
    throw new Error(`easydsh: \u4EC5\u652F\u6301\u660E\u6587\u56DE\u73AF HTTP \u76D1\u542C\uFF1B\u5F53\u524D webServer.getOrigin() \u4E3A ${origin}\uFF0C\u4E0D\u662F\u56DE\u73AF\u5730\u5740\u3002\u8BF7\u4EC5\u7ED1\u5B9A 127.0.0.1 \u6216 ::1\uFF0C\u7531 Cloudflare \u8FB9\u7F18\u7EC8\u6B62 TLS`);
  }
  let disposed = false;
  const lifecycleAbort = new AbortController();
  let jwks;
  let peers;
  let supervisor;
  let unregisterProvider;
  ctx.effect(() => () => {
    disposed = true;
    lifecycleAbort.abort();
    jwks?.stop();
    peers?.dispose();
    if (typeof unregisterProvider === "function") {
      try {
        unregisterProvider();
      } catch (error) {
        logger?.warn?.("easydsh: \u6CE8\u9500\u9274\u6743 Provider \u5931\u8D25", error);
      }
    }
    if (supervisor !== void 0) return supervisor.stop();
  }, "easydsh: lifecycle");
  const probe = await probeTrustedHost(origin, config.publicHostname, { signal: lifecycleAbort.signal });
  if (disposed) return;
  if (probe.verdict === "untrusted") {
    throw new Error(
      `easydsh: DSH \u5C1A\u672A\u63A5\u53D7\u516C\u7F51\u4E3B\u673A\u540D ${config.publicHostname}\uFF08Host \u6821\u9A8C\u8FD4\u56DE 403\uFF09\u3002\u8BF7\u5728\u63D2\u4EF6\u8BBE\u7F6E\u9875\u91CD\u65B0\u4FDD\u5B58\u5E76\u542F\u7528\uFF08\u4F1A\u81EA\u52A8\u5199\u5165 trustedHosts\uFF09\uFF0C\u6216\u4F7F\u7528 --trusted-host ${config.publicHostname} \u542F\u52A8 dsh\u3002\u672A\u542F\u52A8 Provider \u4E0E\u96A7\u9053\u3002`
    );
  }
  if (probe.verdict === "unknown") {
    if (probe.status >= 200 && probe.status < 400) {
      throw new Error(
        `easydsh: \u63A2\u6D4B\u53EF\u4FE1\u4E3B\u673A\u540D ${config.publicHostname} \u65F6 DSH \u8FD4\u56DE\u4E86\u610F\u5916\u7684 HTTP ${probe.status}\uFF08\u5E94\u8FD4\u56DE\u672A\u8BA4\u8BC1\u7684 401 \u6216\u62D2\u7EDD\u7684 403\uFF09\u3002\u4E3A\u907F\u514D Host \u6821\u9A8C\u672A\u751F\u6548\u65F6\u66B4\u9732\u96A7\u9053\uFF0C\u5DF2\u62D2\u7EDD\u542F\u7528\u3002`
      );
    }
    logger?.warn?.(
      `easydsh: \u672A\u80FD\u786E\u8BA4 DSH \u662F\u5426\u63A5\u53D7\u4E3B\u673A\u540D ${config.publicHostname}\uFF08\u63A2\u6D4B\u72B6\u6001 ${probe.status}\uFF09\uFF1B\u7EE7\u7EED\u542F\u7528\uFF0C\u8FDC\u7A0B\u8FD4\u56DE 403 \u65F6\u8BF7\u68C0\u67E5 trustedHosts\u3002`
    );
  }
  jwks = new JwksCache({ issuer: config.issuer, logger });
  const refreshed = await jwks.refresh();
  if (disposed) return;
  if (!refreshed) {
    logger?.warn?.("easydsh: \u9996\u6B21\u62C9\u53D6 JWKS \u5931\u8D25\uFF1B\u6240\u6709\u8FDC\u7A0B\u8BF7\u6C42\u5C06\u88AB\u62D2\u7EDD\uFF0C\u76F4\u5230\u91CD\u8BD5\u6210\u529F");
  }
  let credentialToken = "";
  try {
    const hit = await ctx.credentials.resolve(TUNNEL_TOKEN_REF);
    credentialToken = typeof hit?.value === "string" ? hit.value.trim() : "";
  } catch (error) {
    throw new Error("easydsh: \u8BFB\u53D6 Tunnel Token \u5931\u8D25\uFF08DSH Credentials\uFF09", { cause: error });
  }
  if (disposed) return;
  if (credentialToken === "") {
    throw new Error("easydsh: \u672A\u914D\u7F6E Tunnel Token\uFF08DSH Credentials\uFF09\u3002\u8BF7\u5728\u63D2\u4EF6\u8BBE\u7F6E\u9875\u70B9\u51FB\u300C\u81EA\u52A8\u914D\u7F6E\u5E76\u542F\u7528\u300D\u91CD\u65B0\u751F\u6210\u3002");
  }
  const token = credentialToken;
  try {
    const hit = await ctx.credentials.resolve(CLOUDFLARE_API_TOKEN_REF);
    if (disposed) return;
    const apiToken = typeof hit?.value === "string" ? hit.value.trim() : "";
    if (apiToken === "") {
      logger?.warn?.(
        "easydsh: \u672A\u914D\u7F6E Cloudflare API Token\uFF08DSH Credentials\uFF09\uFF0C\u8DF3\u8FC7 Tunnel ingress \u81EA\u52A8\u540C\u6B65\uFF1BDSH \u91CD\u542F\u540E\u516C\u7F51\u53EF\u80FD\u4E0D\u53EF\u8FBE\uFF0C\u8BF7\u5728\u63D2\u4EF6\u8BBE\u7F6E\u9875\u91CD\u65B0\u70B9\u51FB\u300C\u81EA\u52A8\u914D\u7F6E\u5E76\u542F\u7528\u300D\u3002"
      );
    } else {
      const status = await syncCloudflareIngress({
        token: apiToken,
        hostname: config.publicHostname,
        service: origin,
        signal: AbortSignal.any([lifecycleAbort.signal, AbortSignal.timeout(INGRESS_SYNC_TIMEOUT_MS)])
      });
      if (status === "missing") {
        logger?.warn?.(
          `easydsh: \u672A\u627E\u5230\u4E00\u952E\u914D\u7F6E\u521B\u5EFA\u7684 Tunnel ${tunnelNameFor()}\uFF0C\u8DF3\u8FC7 Tunnel ingress \u81EA\u52A8\u540C\u6B65\uFF1B\u8BF7\u91CD\u65B0\u70B9\u51FB\u300C\u81EA\u52A8\u914D\u7F6E\u5E76\u542F\u7528\u300D\u3002`
        );
      } else if (status === "updated") {
        logger?.info?.(`easydsh: \u5DF2\u5C06 Tunnel ingress \u7684 ${config.publicHostname} \u6307\u5411\u5F53\u524D DSH \u5730\u5740 ${origin}\u3002`);
      }
    }
  } catch (error) {
    if (disposed) return;
    logger?.warn?.(
      `easydsh: \u81EA\u52A8\u540C\u6B65 Tunnel ingress \u5931\u8D25\uFF08${errorMessage(error)}\uFF09\uFF1B\u5C06\u7EE7\u7EED\u542F\u52A8 cloudflared\uFF0C\u516C\u7F51\u4E0D\u53EF\u8FBE\u65F6\u8BF7\u91CD\u65B0\u70B9\u51FB\u300C\u81EA\u52A8\u914D\u7F6E\u5E76\u542F\u7528\u300D\u3002`
    );
  }
  if (disposed) return;
  try {
    await resolveCloudflaredExecutable(ctx.subprocess);
  } catch (error) {
    throw new Error(
      "easydsh: \u627E\u4E0D\u5230 cloudflared \u53EF\u6267\u884C\u6587\u4EF6\u3002\u8BF7\u5B89\u88C5 cloudflared\uFF08\u5982 brew install cloudflared\uFF09\uFF0C\u5E76\u786E\u8BA4\u5176\u5728 PATH \u6216\u5E38\u89C1\u5B89\u88C5\u4F4D\u7F6E\uFF08/opt/homebrew/bin/cloudflared\u3001/usr/local/bin/cloudflared\uFF09\u3002",
      { cause: error }
    );
  }
  if (disposed) return;
  peers = new PeerStore({
    createPeer: () => ctx.connection.createPeer({ principal: { kind: "owner" }, interactions: "answer" }),
    clockSkewMs: config.clockSkewSeconds * 1e3,
    logger
  });
  unregisterProvider = ctx.connection.authentication.register({
    authenticate: (request) => authenticateRequest(request, { config, jwks, peers, logger })
  });
  ctx.on("webserver/request", async (request, response, next) => {
    if (request.socket?.destroyed || response.destroyed) return;
    const retryCookie = hasCookie(request.headers, ACCESS_LOGIN_RETRY_COOKIE);
    if (!isAccessLoginNavigation(request, config.publicHostname)) {
      if (retryCookie) appendSetCookie(response, ACCESS_LOGIN_RETRY_CLEAR_COOKIE);
      await next();
      return;
    }
    if (retryCookie || verifyRequestAccess(request, { config, jwks, logger }) === void 0) {
      await next();
      return;
    }
    response.writeHead(200, ACCESS_LOGIN_RETRY_HEADERS);
    response.end(ACCESS_LOGIN_RETRY_HTML);
  });
  ctx.on("webserver/upgrade", (request, socket, head, peer, next) => {
    if (peer?.signal?.aborted === true) {
      socket.destroy();
      return;
    }
    if (peer !== void 0 && peers.isOwned(peer.id)) peers.attachSocket(peer.id, socket);
    return next();
  });
  supervisor = new CloudflaredSupervisor({
    subprocess: ctx.subprocess,
    logger,
    token,
    cwd: process.cwd()
  });
  supervisor.start();
  logger?.info?.(`easydsh: \u5DF2\u542F\u7528\uFF08\u4E3B\u673A\u540D ${config.publicHostname}\uFF09`);
}
export {
  Config,
  apply,
  authenticateRequest,
  candidateTokens,
  inject,
  name
};
