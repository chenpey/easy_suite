/* dsh-easy-remote 0.3.0 | MIT | bundles @deepseek-ai/schemastery (MIT) */

// src/index.js
import { promises as fs5 } from "node:fs";
import { tmpdir } from "node:os";
import { join as join5 } from "node:path";

// node_modules/.pnpm/@deepseek-ai+cosmokit@1.10.0/node_modules/@deepseek-ai/cosmokit/lib/index.js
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

// node_modules/.pnpm/@deepseek-ai+schemastery@3.20.0/node_modules/@deepseek-ai/schemastery/lib/index.mjs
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
  "<title>Easy Remote</title>",
  "<script>location.reload()</script>",
  "</head>",
  "<body>",
  '<p><a href="">Continue to Easy Remote</a></p>',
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
  return url.username === "" && url.password === "" && url.hostname === publicHostname;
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

// ../../core/access-jwt.js
import { createPublicKey, verify as verifySignature } from "node:crypto";

// ../../core/errors.js
function errorMessage(error) {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

// ../../core/access-jwt.js
var BASE64URL = /^[A-Za-z0-9_-]+$/;
var MAX_TOKEN_LENGTH = 8 * 1024;
var MAX_JWKS_BYTES = 64 * 1024;
var MAX_JWKS_KEYS = 16;
var EMAIL_ENTRY = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
var DOMAIN_ENTRY = /^@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
var SUB_ENTRY = /^sub:\S+$/;
var MAX_CLOCK_SKEW_SECONDS = 120;
function normalizeIssuer(raw) {
  let value = String(raw ?? "").trim();
  if (value === "") throw new Error("teamDomain \u5FC5\u586B\uFF0C\u4F8B\u5982 https://your-team.cloudflareaccess.com");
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
  const skewMs = clockSkewSeconds * 1e3;
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) return { ok: false, reason: "expiry" };
  if (now >= payload.exp * 1e3 + skewMs) return { ok: false, reason: "expired" };
  if (payload.nbf !== void 0) {
    if (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf)) return { ok: false, reason: "not-before" };
    if (now < payload.nbf * 1e3 - skewMs) return { ok: false, reason: "not-before" };
  }
  if (payload.iat !== void 0) {
    if (typeof payload.iat !== "number" || !Number.isFinite(payload.iat)) return { ok: false, reason: "issued-at" };
    if (now < payload.iat * 1e3 - skewMs) return { ok: false, reason: "issued-at" };
  }
  return { ok: true, claims: payload };
}
function isAllowedIdentityEntry(entry) {
  return typeof entry === "string" && (EMAIL_ENTRY.test(entry) || DOMAIN_ENTRY.test(entry) || SUB_ENTRY.test(entry));
}
function isIdentityAllowed(claims, allowedIdentities) {
  if (!Array.isArray(allowedIdentities) || allowedIdentities.length === 0) return true;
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
  for (const jwk of document.keys.slice(0, MAX_JWKS_KEYS)) {
    if (jwk === null || typeof jwk !== "object" || jwk.kty !== "RSA") continue;
    if (typeof jwk.kid !== "string" || jwk.kid === "") continue;
    if (jwk.use !== void 0 && jwk.use !== "sig") continue;
    if (jwk.alg !== void 0 && jwk.alg !== "RS256") continue;
    try {
      const key = createPublicKey({ key: jwk, format: "jwk" });
      if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) continue;
      keys.set(jwk.kid, key);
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
    logPrefix = "easyremote",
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

// ../../core/config.js
import { homedir } from "node:os";
import { join } from "node:path";
var TUNNEL_TOKEN_REF = "CLOUDFLARE_TUNNEL_TOKEN";
var CLOUDFLARE_API_TOKEN_REF = "CLOUDFLARE_API_TOKEN";
var MAX_CLOCK_SKEW_SECONDS2 = 120;
function expandHome(value) {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(homedir(), value.slice(2));
  return value;
}
function resolveSharedStateDir(env = process.env) {
  const override = typeof env?.EASYREMOTE_HOME === "string" ? env.EASYREMOTE_HOME.trim() : "";
  return override === "" ? join(homedir(), ".easyremote") : expandHome(override);
}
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
  if (hostname.includes(":") || /^\d+(?:\.\d+){3}$/.test(hostname)) {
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

// ../../core/file-lock.js
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { promises as fs } from "node:fs";
import { dirname, join as join2 } from "node:path";
var DEFAULT_LOCK_FILE = "cloudflare-ingress.lock";
var DEFAULT_STALE_MS = 75e3;
var DEFAULT_TIMEOUT_MS = 1e4;
var DEFAULT_POLL_MS = 50;
var memoryQueue = Promise.resolve();
function sleep(ms) {
  return new Promise((resolve2) => setTimeout(resolve2, ms));
}
function withMemoryLock(task) {
  const run = memoryQueue.then(task, task);
  memoryQueue = run.then(() => void 0, () => void 0);
  return run;
}
async function readLockSnapshot(lockPath) {
  try {
    const handle = await fs.open(lockPath, "r");
    try {
      const raw = await handle.readFile("utf8");
      const mtimeMs = (await handle.stat()).mtimeMs;
      return { raw, mtimeMs };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error?.code === "ENOENT") return void 0;
    throw error;
  }
}
function lockCreatedAt(raw, mtimeMs) {
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed?.createdAt === "number" && Number.isFinite(parsed.createdAt)) return parsed.createdAt;
  } catch {
  }
  return mtimeMs;
}
function isLockStale(raw, mtimeMs, staleMs) {
  return Date.now() - lockCreatedAt(raw, mtimeMs) > staleMs;
}
async function restoreClaimedLock(claimPath, lockPath) {
  try {
    await fs.link(claimPath, lockPath);
  } catch (error) {
    if (error?.code === "EEXIST" || error?.code === "ENOENT") return;
    try {
      await fs.copyFile(claimPath, lockPath, fsConstants.COPYFILE_EXCL);
    } catch (copyError) {
      if (copyError?.code !== "EEXIST" && copyError?.code !== "ENOENT") throw copyError;
    }
  }
}
async function stealStaleLock(lockPath, staleMs) {
  const snapshot2 = await readLockSnapshot(lockPath);
  if (snapshot2 === void 0) return false;
  if (!isLockStale(snapshot2.raw, snapshot2.mtimeMs, staleMs)) return false;
  const claimPath = `${lockPath}.${randomBytes(8).toString("hex")}.stale`;
  try {
    try {
      await fs.rename(lockPath, claimPath);
    } catch (error) {
      if (error?.code === "ENOENT") return false;
      throw error;
    }
    const claimed = await readLockSnapshot(claimPath);
    if (claimed === void 0) return false;
    if (claimed.raw !== snapshot2.raw || !isLockStale(claimed.raw, claimed.mtimeMs, staleMs)) {
      await restoreClaimedLock(claimPath, lockPath);
      return false;
    }
    return true;
  } finally {
    try {
      await fs.rm(claimPath, { force: true });
    } catch {
    }
  }
}
async function acquireFileLock(lockPath, { staleMs, timeoutMs, pollMs, onTimeout }) {
  await fs.mkdir(dirname(lockPath), { recursive: true, mode: 448 });
  const token = randomBytes(12).toString("hex");
  const deadline = Date.now() + timeoutMs;
  for (; ; ) {
    try {
      const handle = await fs.open(lockPath, "wx", 384);
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), "utf8");
      } finally {
        await handle.close();
      }
      return token;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    await stealStaleLock(lockPath, staleMs);
    if (Date.now() >= deadline) {
      throw onTimeout();
    }
    await sleep(pollMs);
  }
}
async function releaseFileLock(lockPath, token) {
  try {
    const current = await readLockSnapshot(lockPath);
    if (current === void 0) return;
    if (JSON.parse(current.raw)?.token !== token) return;
  } catch {
    return;
  }
  const claimPath = `${lockPath}.${randomBytes(8).toString("hex")}.release`;
  try {
    try {
      await fs.rename(lockPath, claimPath);
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    const snapshot2 = await readLockSnapshot(claimPath);
    if (snapshot2 === void 0) return;
    let parsed;
    try {
      parsed = JSON.parse(snapshot2.raw);
    } catch {
      await restoreClaimedLock(claimPath, lockPath);
      return;
    }
    if (parsed?.token !== token) await restoreClaimedLock(claimPath, lockPath);
  } catch {
  } finally {
    try {
      await fs.rm(claimPath, { force: true });
    } catch {
    }
  }
}
async function withFileLock(lockDir, task, {
  lockFile = DEFAULT_LOCK_FILE,
  staleMs = DEFAULT_STALE_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  pollMs = DEFAULT_POLL_MS,
  onTimeout = () => new Error("\u7B49\u5F85\u6587\u4EF6\u9501\u8D85\u65F6")
} = {}) {
  const directory = typeof lockDir === "string" ? lockDir.trim() : "";
  if (directory === "") return withMemoryLock(task);
  const lockPath = join2(directory, lockFile);
  const token = await acquireFileLock(lockPath, { staleMs, timeoutMs, pollMs, onTimeout });
  try {
    return await task();
  } finally {
    await releaseFileLock(lockPath, token);
  }
}

// ../../core/cloudflare-api.js
var DEFAULT_CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";
var DEFAULT_TIMEOUT_MS2 = 15e3;
var PAGE_SIZE = 100;
var MAX_PAGES = 20;
var ACCESS_SESSION_DURATION = "720h";
function withIngressLock(lockDir, task) {
  return withFileLock(lockDir, task, {
    onTimeout: () => new CloudflareApiError("\u7B49\u5F85 Cloudflare ingress \u9501\u8D85\u65F6\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002", { code: "lock-timeout" })
  });
}
var PutFailure = class extends Error {
  constructor(cause) {
    super(cause instanceof Error ? cause.message : "Cloudflare ingress \u5199\u5165\u5931\u8D25");
    this.cause = cause;
  }
};
async function updateTunnelConfiguration({ api, accountId, tunnelId, buildNext, lockDir }) {
  const attempt = async () => {
    const current = await api.getTunnelConfiguration(accountId, tunnelId);
    const next = buildNext(current);
    if (next === void 0) return "unchanged";
    try {
      await api.putTunnelConfiguration(accountId, tunnelId, next);
    } catch (error) {
      throw new PutFailure(error);
    }
    return "updated";
  };
  return withIngressLock(lockDir, async () => {
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof PutFailure)) throw error;
      const cause = error.cause;
      if (!(cause instanceof CloudflareApiError) || cause.code === "permission" || cause.code === "aborted") {
        throw cause;
      }
      try {
        return await attempt();
      } catch (retryError) {
        throw retryError instanceof PutFailure ? retryError.cause : retryError;
      }
    }
  });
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
      "\u68C0\u6D4B\u5230 Account API Token\uFF08cfat_\uFF09\uFF1BEasy Remote \u9700\u8981\u4F7F\u7528 User API Token\u3002\u8BF7\u5230 Cloudflare \u7684 My Profile \u2192 API Tokens \u521B\u5EFA\uFF0C\u6216\u6539\u7528 cfut_ \u5F00\u5934\u7684\u7528\u6237 Token\u3002",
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
  timeoutMs = DEFAULT_TIMEOUT_MS2,
  signal,
  displayName = "Easy Remote"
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
      const payload = await request("GET", `/zones?name=${encodeURIComponent(candidate)}&per_page=50`);
      const zones = Array.isArray(payload.result) ? payload.result : [];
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
    createAccessApplication,
    deleteAccessApplication,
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
var SHARED_TUNNEL_NAME = "easyremote";
function tunnelNameFor() {
  return SHARED_TUNNEL_NAME;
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
  timeoutMs = DEFAULT_TIMEOUT_MS2,
  signal,
  lockDir
}) {
  const host = normalizePublicHostname(hostname);
  if (typeof service !== "string" || service.trim() === "") {
    throw new CloudflareApiError("\u65E0\u6CD5\u8BFB\u53D6 Easy Remote \u7684\u76D1\u542C\u5730\u5740\u3002", { code: "service-unavailable" });
  }
  const api = createCloudflareClient({ token, fetchImpl, apiBase, timeoutMs, signal });
  const zone = await api.resolveZone(host);
  const tunnel = await api.findTunnel(zone.accountId, tunnelNameFor());
  if (tunnel === void 0) return "missing";
  return updateTunnelConfiguration({
    api,
    accountId: zone.accountId,
    tunnelId: tunnel.id,
    lockDir,
    buildNext: (current) => {
      const ingress = Array.isArray(current?.ingress) ? current.ingress : [];
      const published = ingress.find((rule) => typeof rule?.hostname === "string" && rule.hostname.trim().toLowerCase().replace(/\.$/, "") === host && !(typeof rule?.path === "string" && rule.path !== ""));
      if (published?.service === service) return void 0;
      return withPublishedApplication(current, host, service);
    }
  });
}

// src/cloudflared.js
import { randomUUID } from "node:crypto";
import { promises as fs3 } from "node:fs";
import { basename as basename2 } from "node:path";

// ../../core/cloudflared-env.js
function buildChildEnv(ambient = process.env, { token } = {}) {
  const env = { ...ambient };
  for (const key of Object.keys(env)) {
    if (/^(?:TUNNEL_|CLOUDFLARE_)/i.test(key)) env[key] = void 0;
  }
  env.TUNNEL_LOGLEVEL = "info";
  if (token !== void 0) env.TUNNEL_TOKEN = token;
  return env;
}

// ../../core/cloudflared-lease.js
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs2 } from "node:fs";
import { basename, join as join3 } from "node:path";
import { promisify } from "node:util";
var runExecFile = promisify(execFile);
var LEASE_PREFIX = "cloudflared-lease-";
var LEASE_HEARTBEAT_INTERVAL_MS = 15e3;
var DEFAULT_LEASE_TTL_MS = 45e3;
var SPAWN_CLAIM_TTL_MS = 3e4;
function tunnelTokenHash(token) {
  if (typeof token !== "string" || token.trim() === "") return "";
  return createHash("sha256").update(token.trim()).digest("hex").slice(0, 16);
}
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}
function normalizeExecutableName(name2) {
  if (typeof name2 !== "string" || name2.trim() === "") return "cloudflared";
  const base = basename(name2.trim()).toLowerCase();
  return base || "cloudflared";
}
async function isCloudflaredCommand(pid, expectedName = "cloudflared") {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === "win32") return true;
  try {
    const { stdout } = await runExecFile("ps", ["-p", String(pid), "-o", "command="], { timeout: 2e3 });
    const line = stdout.trim().toLowerCase();
    if (line === "") return false;
    const expected = normalizeExecutableName(expectedName);
    if (line.includes("cloudflared") || line.includes(expected)) return true;
    return line.includes("tunnel") && line.includes("--no-autoupdate");
  } catch {
    return true;
  }
}
function leaseFilePath(stateDir, hash) {
  return join3(stateDir, `${LEASE_PREFIX}${hash}.json`);
}
function leaseLockName(hash) {
  return `${LEASE_PREFIX}${hash}.lock`;
}
async function readLeaseRaw(filePath) {
  try {
    const raw = await fs2.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return void 0;
    return parsed;
  } catch {
    return void 0;
  }
}
async function writeLeaseAtomic(filePath, record) {
  const temp = `${filePath}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  await fs2.writeFile(temp, `${JSON.stringify(record)}
`, { mode: 384 });
  if (process.platform !== "win32") await fs2.chmod(temp, 384).catch(() => {
  });
  await fs2.rename(temp, filePath);
}
async function isLeaseRecordAlive(record, {
  isAlive = isProcessAlive,
  verifyCloudflared = isCloudflaredCommand,
  ttlMs = DEFAULT_LEASE_TTL_MS,
  now = Date.now()
} = {}) {
  if (!record || typeof record !== "object") return false;
  const updatedAt = Number(record.updatedAt ?? 0);
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return false;
  const age = now - updatedAt;
  const childPid = Number(record.pid);
  const ownerPid = Number(record.ownerPid);
  if (Number.isInteger(childPid) && childPid > 0) {
    if (age > ttlMs) return false;
    if (!isAlive(childPid)) return false;
    if (Number.isInteger(ownerPid) && ownerPid > 0 && !isAlive(ownerPid)) return false;
    if (childPid !== ownerPid && typeof verifyCloudflared === "function") {
      return await verifyCloudflared(childPid, normalizeExecutableName(record.executableName));
    }
    return true;
  }
  if (Number.isInteger(ownerPid) && ownerPid > 0 && isAlive(ownerPid)) {
    return age >= 0 && age < SPAWN_CLAIM_TTL_MS;
  }
  return false;
}
async function tryClaimCloudflaredLease({
  stateDir,
  token,
  ownerId,
  isAlive = isProcessAlive,
  verifyCloudflared = isCloudflaredCommand,
  ttlMs = DEFAULT_LEASE_TTL_MS,
  now
}) {
  const hash = tunnelTokenHash(token);
  if (typeof stateDir !== "string" || stateDir.trim() === "" || hash === "") {
    return { role: "leader" };
  }
  const filePath = leaseFilePath(stateDir, hash);
  return withFileLock(stateDir, async () => {
    const existing = await readLeaseRaw(filePath);
    const alive = existing !== void 0 && existing.ownerId !== ownerId && await isLeaseRecordAlive(existing, {
      isAlive,
      verifyCloudflared,
      ttlMs,
      now: now ?? Date.now()
    });
    if (alive) {
      const childPid = Number.isInteger(existing.pid) && existing.pid > 0 ? existing.pid : 0;
      return {
        role: "follower",
        holderPid: childPid || Number(existing.ownerPid) || 0,
        childPid,
        holderOwnerPid: Number(existing.ownerPid) || 0
      };
    }
    await fs2.mkdir(stateDir, { recursive: true, mode: 448 });
    await writeLeaseAtomic(filePath, {
      pid: 0,
      ownerPid: process.pid,
      ownerId,
      tokenHash: hash,
      executableName: "cloudflared",
      updatedAt: now ?? Date.now()
    });
    return { role: "leader" };
  }, { lockFile: leaseLockName(hash) });
}
async function updateCloudflaredLeasePid({
  stateDir,
  token,
  ownerId,
  pid,
  executableName,
  now
}) {
  const hash = tunnelTokenHash(token);
  if (typeof stateDir !== "string" || stateDir.trim() === "" || hash === "") return false;
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const filePath = leaseFilePath(stateDir, hash);
  return withFileLock(stateDir, async () => {
    const existing = await readLeaseRaw(filePath);
    if (existing?.ownerId !== ownerId) return false;
    await writeLeaseAtomic(filePath, {
      ...existing,
      pid,
      ownerPid: process.pid,
      executableName: executableName !== void 0 ? normalizeExecutableName(executableName) : normalizeExecutableName(existing.executableName),
      updatedAt: now ?? Date.now()
    });
    return true;
  }, { lockFile: leaseLockName(hash) });
}
async function refreshCloudflaredLease({
  stateDir,
  token,
  ownerId,
  pid,
  executableName,
  now
}) {
  return updateCloudflaredLeasePid({ stateDir, token, ownerId, pid, executableName, now });
}
async function releaseCloudflaredLease({ stateDir, token, ownerId }) {
  const hash = tunnelTokenHash(token);
  if (typeof stateDir !== "string" || stateDir.trim() === "" || hash === "") return;
  const filePath = leaseFilePath(stateDir, hash);
  await withFileLock(stateDir, async () => {
    const existing = await readLeaseRaw(filePath);
    if (existing?.ownerId !== ownerId) return;
    await fs2.rm(filePath, { force: true });
  }, { lockFile: leaseLockName(hash) }).catch(() => {
  });
}
async function inspectCloudflaredLease({
  stateDir,
  token,
  isAlive = isProcessAlive,
  verifyCloudflared = isCloudflaredCommand,
  ttlMs = DEFAULT_LEASE_TTL_MS,
  now
}) {
  const hash = tunnelTokenHash(token);
  if (typeof stateDir !== "string" || stateDir.trim() === "" || hash === "") {
    return { active: false, pid: 0, ownerPid: 0, ownerId: "" };
  }
  const existing = await readLeaseRaw(leaseFilePath(stateDir, hash));
  const alive = await isLeaseRecordAlive(existing, {
    isAlive,
    verifyCloudflared,
    ttlMs,
    now: now ?? Date.now()
  });
  if (!alive) {
    return { active: false, pid: 0, childPid: 0, ownerPid: 0, ownerId: "" };
  }
  const childPid = Number.isInteger(existing.pid) && existing.pid > 0 ? existing.pid : 0;
  return {
    active: true,
    pid: childPid || Number(existing.ownerPid) || 0,
    childPid,
    ownerPid: Number(existing.ownerPid) || 0,
    ownerId: typeof existing.ownerId === "string" ? existing.ownerId : ""
  };
}

// src/cloudflared.js
var MAX_BACKOFF_MS = 3e4;
var OUTPUT_RING_BYTES = 8 * 1024;
var FOLLOWER_POLL_MS = 1e4;
var CONNECTED_PATTERN = /Registered tunnel connection/i;
function buildIngressConfig({ tunnelId, credentialsFile, publicHostname, origin }) {
  const q = (value) => JSON.stringify(value);
  return [
    `tunnel: ${q(tunnelId)}`,
    `credentials-file: ${q(credentialsFile)}`,
    "ingress:",
    `  - hostname: ${q(publicHostname)}`,
    `    service: ${q(origin)}`,
    "  - service: http_status:404",
    ""
  ].join("\n");
}
function buildInvocation({ mode, executable, configPath, tunnelId, token }) {
  if (mode === "local") {
    if (typeof configPath !== "string" || configPath === "" || typeof tunnelId !== "string" || tunnelId === "") {
      throw new Error("local \u6A21\u5F0F\u7F3A\u5C11 configPath \u6216 tunnelId");
    }
    return {
      argv: [executable, "tunnel", "--no-autoupdate", "--config", configPath, "run", tunnelId],
      env: {}
    };
  }
  if (mode === "token") {
    if (typeof token !== "string" || token === "") throw new Error("token \u6A21\u5F0F\u7F3A\u5C11 tunnel token");
    return {
      argv: [executable, "tunnel", "--no-autoupdate", "run"],
      env: { TUNNEL_TOKEN: token }
    };
  }
  throw new Error(`\u672A\u77E5 tunnelMode: ${String(mode)}`);
}
var CLOUDFLARED_FALLBACK_PATHS = ["/opt/homebrew/bin/cloudflared", "/usr/local/bin/cloudflared"];
async function resolveCloudflaredExecutable(subprocess, configuredPath = "") {
  if (configuredPath !== "") return subprocess.resolveExecutable(configuredPath);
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
async function waitForExit(handle, timeoutMs) {
  try {
    return await handle.waitForExit(AbortSignal.timeout(timeoutMs));
  } catch {
    return false;
  }
}
var CloudflaredSupervisor = class {
  #subprocess;
  #logger;
  #config;
  #token;
  #tempDir;
  #configPath;
  #sharedStateDir;
  #leaseOwnerId = "";
  #leaseOps = /* @__PURE__ */ new Set();
  #heartbeatTimer;
  #followerTimer;
  #stopped = false;
  #started = false;
  #stopPromise;
  #fencingPromise;
  #lingeringHandles = /* @__PURE__ */ new Set();
  #handle;
  #retryTimer;
  #restarts = 0;
  #startedAt = 0;
  #connected = false;
  constructor({ subprocess, logger, config, token, tempDir, configPath, sharedStateDir = "" }) {
    this.#subprocess = subprocess;
    this.#logger = logger;
    this.#config = config;
    this.#token = token;
    this.#tempDir = tempDir;
    this.#configPath = configPath;
    this.#sharedStateDir = typeof sharedStateDir === "string" ? sharedStateDir : "";
  }
  /** Begin supervising cloudflared. Never throws to the caller; failures retry with backoff. */
  start() {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    void this.#spawnLoop().catch((error) => {
      if (this.#stopped) return;
      this.#logger?.warn?.(`easy-remote: cloudflared \u76D1\u7763\u5FAA\u73AF\u5F02\u5E38\uFF08${errorMessage(error)}\uFF09`);
      this.#backoff();
    });
  }
  /**
   * Stop supervising and terminate the child. Resolves only after the child is
   * confirmed exited (state directory removed) or the warning above was logged.
   * Concurrent callers share the same stop operation.
   */
  stop() {
    if (this.#stopPromise !== void 0) return this.#stopPromise;
    this.#stopped = true;
    this.#stopPromise = this.#doStop();
    return this.#stopPromise;
  }
  #clearFollowerPoll() {
    if (this.#followerTimer !== void 0) {
      clearInterval(this.#followerTimer);
      this.#followerTimer = void 0;
    }
  }
  #clearHeartbeat() {
    if (this.#heartbeatTimer !== void 0) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = void 0;
    }
  }
  #usesSharedLease() {
    return this.#config?.tunnelMode === "token" && typeof this.#token === "string" && this.#token !== "" && this.#sharedStateDir !== "";
  }
  #trackLeaseOp(promise) {
    this.#leaseOps.add(promise);
    const done = () => this.#leaseOps.delete(promise);
    promise.then(done, done);
    return promise;
  }
  async #settleLeaseOps() {
    while (this.#leaseOps.size > 0) {
      await Promise.allSettled([...this.#leaseOps]);
    }
  }
  async #releaseAttemptLease(ownerId) {
    if (ownerId === "") return;
    if (this.#leaseOwnerId === ownerId) {
      this.#leaseOwnerId = "";
      this.#clearHeartbeat();
    }
    if (this.#usesSharedLease()) {
      await releaseCloudflaredLease({
        stateDir: this.#sharedStateDir,
        token: this.#token,
        ownerId
      });
    }
  }
  async #terminateHandle(handle) {
    try {
      handle.terminate();
    } catch (error) {
      this.#logger?.warn?.(`easy-remote: \u7EC8\u6B62 cloudflared \u5931\u8D25\uFF08${errorMessage(error)}\uFF09`);
    }
    let exited = await waitForExit(handle, 6e3);
    if (!exited) {
      try {
        handle.terminate();
      } catch (error) {
        this.#logger?.warn?.(`easy-remote: \u518D\u6B21\u7EC8\u6B62 cloudflared \u5931\u8D25\uFF08${errorMessage(error)}\uFF09`);
      }
      exited = await waitForExit(handle, 3e3);
    }
    if (!exited) {
      let signaled = false;
      if (typeof handle.kill === "function") {
        try {
          handle.kill("SIGKILL");
          signaled = true;
        } catch (error) {
          if (error?.code !== "ESRCH") {
            this.#logger?.warn?.(`easy-remote: SIGKILL \u7EC8\u6B62 cloudflared \u5931\u8D25\uFF08${errorMessage(error)}\uFF09`);
          }
        }
      }
      exited = await waitForExit(handle, signaled ? 2e3 : 500);
    }
    return exited;
  }
  async #doStop() {
    if (this.#retryTimer !== void 0) {
      clearTimeout(this.#retryTimer);
      this.#retryTimer = void 0;
    }
    this.#clearFollowerPoll();
    this.#clearHeartbeat();
    if (this.#leaseOps.size > 0) await this.#settleLeaseOps();
    let allExited = true;
    if (this.#fencingPromise !== void 0) {
      await this.#fencingPromise;
    }
    const handle = this.#handle;
    if (handle !== void 0) {
      const exited = await this.#terminateHandle(handle);
      if (exited) {
        if (this.#handle === handle) this.#handle = void 0;
      } else {
        this.#lingeringHandles.add(handle);
        allExited = false;
      }
    }
    for (const lingering of [...this.#lingeringHandles]) {
      if (lingering === handle) continue;
      const exited = await this.#terminateHandle(lingering);
      if (exited) this.#lingeringHandles.delete(lingering);
      else allExited = false;
    }
    if (!allExited) {
      this.#stopPromise = void 0;
      this.#leaseOwnerId = "";
      this.#logger?.warn?.(`easy-remote: cloudflared \u672A\u5728\u671F\u9650\u5185\u9000\u51FA\uFF1B\u4FDD\u7559\u4E34\u65F6\u76EE\u5F55 ${this.#tempDir} \u4E14\u6682\u4E0D\u91CA\u653E\u5171\u4EAB\u79DF\u7EA6`);
      return;
    }
    await this.#releaseAttemptLease(this.#leaseOwnerId);
    try {
      await fs3.rm(this.#tempDir, { recursive: true, force: true });
    } catch (error) {
      this.#logger?.warn?.(`easy-remote: \u6E05\u7406\u4E34\u65F6\u76EE\u5F55\u5931\u8D25\uFF08${errorMessage(error)}\uFF09`);
    }
  }
  async #spawnLoop() {
    if (this.#stopped) return;
    let ownerId = "";
    if (this.#usesSharedLease()) {
      ownerId = randomUUID();
      let claim;
      try {
        claim = await tryClaimCloudflaredLease({
          stateDir: this.#sharedStateDir,
          token: this.#token,
          ownerId
        });
      } catch (error) {
        if (this.#stopped) return;
        this.#logger?.warn?.(`easy-remote: \u68C0\u67E5\u5171\u4EAB cloudflared \u79DF\u7EA6\u5931\u8D25\uFF0C\u5C06\u9000\u907F\u91CD\u8BD5\uFF08${errorMessage(error)}\uFF09`);
        this.#backoff();
        return;
      }
      if (this.#stopped) {
        if (claim.role === "leader") {
          await releaseCloudflaredLease({
            stateDir: this.#sharedStateDir,
            token: this.#token,
            ownerId
          });
        }
        return;
      }
      if (claim.role === "follower") {
        this.#connected = claim.childPid > 0;
        this.#logger?.info?.(`easy-remote: \u68C0\u6D4B\u5230\u540C\u96A7\u9053 cloudflared \u5DF2\u5728\u8FD0\u884C\uFF08PID ${claim.holderPid}\uFF09\uFF0C\u590D\u7528\u5171\u4EAB\u96A7\u9053\u8FDB\u7A0B`);
        this.#watchFollower();
        return;
      }
      this.#leaseOwnerId = ownerId;
    }
    let executable;
    try {
      executable = await resolveCloudflaredExecutable(this.#subprocess, this.#config.cloudflaredPath);
    } catch (error) {
      await this.#releaseAttemptLease(ownerId);
      if (this.#stopped) return;
      this.#logger?.warn?.("easy-remote: \u627E\u4E0D\u5230\u53EF\u6267\u884C\u7684 cloudflared", error);
      this.#backoff();
      return;
    }
    if (this.#stopped) {
      await this.#releaseAttemptLease(ownerId);
      return;
    }
    let invocation;
    try {
      invocation = buildInvocation({
        mode: this.#config.tunnelMode,
        executable,
        configPath: this.#configPath,
        tunnelId: this.#config.tunnelId,
        token: this.#token
      });
    } catch (error) {
      await this.#releaseAttemptLease(ownerId);
      this.#logger?.warn?.(`easy-remote: cloudflared \u53C2\u6570\u65E0\u6548\uFF08${errorMessage(error)}\uFF09`);
      return;
    }
    let handle;
    try {
      handle = this.#subprocess.spawn({
        argv: invocation.argv,
        cwd: this.#tempDir,
        stdio: { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
        graceMs: 5e3,
        env: buildChildEnv(process.env, { token: invocation.env.TUNNEL_TOKEN })
      });
    } catch (error) {
      await this.#releaseAttemptLease(ownerId);
      if (this.#stopped) return;
      this.#logger?.warn?.(`easy-remote: cloudflared \u542F\u52A8\u5931\u8D25\uFF08${errorMessage(error)}\uFF09`);
      this.#backoff();
      return;
    }
    const executableName = basename2(executable);
    this.#handle = handle;
    this.#startedAt = performance.now();
    this.#connected = false;
    let fenced = false;
    const onLeaseLost = () => {
      if (fenced || this.#stopped || this.#leaseOwnerId !== ownerId) return;
      fenced = true;
      this.#clearHeartbeat();
      this.#leaseOwnerId = "";
      this.#connected = false;
      this.#logger?.warn?.("easy-remote: \u5171\u4EAB cloudflared \u79DF\u7EA6\u5DF2\u88AB\u5176\u4ED6\u5B9E\u4F8B\u63A5\u7BA1\uFF0C\u6B63\u5728\u505C\u6B62\u672C\u5730\u65E7\u8FDB\u7A0B\u5E76\u5207\u6362\u4E3A\u8DDF\u968F\u6A21\u5F0F");
      if (this.#handle === handle) this.#handle = void 0;
      this.#lingeringHandles.add(handle);
      const termination = this.#terminateHandle(handle);
      this.#fencingPromise = termination;
      void termination.then((exited) => {
        if (this.#fencingPromise === termination) this.#fencingPromise = void 0;
        if (exited) this.#lingeringHandles.delete(handle);
        if (this.#stopped) return;
        if (!exited) {
          this.#logger?.warn?.("easy-remote: \u5171\u4EAB cloudflared \u5931\u79DF\u540E\u65E7\u8FDB\u7A0B\u672A\u80FD\u9000\u51FA\uFF0C\u5DF2\u6682\u505C\u5207\u6362\u4EE5\u907F\u514D\u91CD\u590D\u8FDB\u7A0B");
          void handle.done.then(() => {
            this.#lingeringHandles.delete(handle);
            if (this.#stopped) return;
            void this.#spawnLoop().catch((error) => {
              if (this.#stopped) return;
              this.#logger?.warn?.(`easy-remote: cloudflared \u5EF6\u8FDF\u5207\u6362\u5F02\u5E38\uFF08${errorMessage(error)}\uFF09`);
              this.#backoff();
            });
          }, () => {
            this.#lingeringHandles.delete(handle);
          });
          return;
        }
        void this.#spawnLoop().catch((error) => {
          if (this.#stopped) return;
          this.#logger?.warn?.(`easy-remote: cloudflared \u79DF\u7EA6\u5207\u6362\u5F02\u5E38\uFF08${errorMessage(error)}\uFF09`);
          this.#backoff();
        });
      });
    };
    if (ownerId !== "") {
      const childPid = Number.isInteger(handle?.pid) && handle.pid > 0 ? handle.pid : process.pid;
      void this.#trackLeaseOp(
        updateCloudflaredLeasePid({
          stateDir: this.#sharedStateDir,
          token: this.#token,
          ownerId,
          pid: childPid,
          executableName
        }).then((ok) => {
          if (!ok) onLeaseLost();
        }).catch((error) => {
          this.#logger?.warn?.(`easy-remote: \u66F4\u65B0\u5171\u4EAB cloudflared \u79DF\u7EA6 PID \u5931\u8D25\uFF08${errorMessage(error)}\uFF09`);
        })
      );
      this.#startHeartbeat(ownerId, childPid, executableName, onLeaseLost);
    }
    this.#watch(handle);
    const onEnd = () => {
      if (this.#handle === handle) this.#handle = void 0;
      if (this.#stopped || fenced) return;
      void this.#trackLeaseOp(this.#releaseAttemptLease(ownerId));
      if (performance.now() - this.#startedAt >= 6e4) this.#restarts = 0;
    };
    handle.done.then((outcome) => {
      onEnd();
      if (this.#stopped || fenced) return;
      this.#logger?.warn?.(`easy-remote: cloudflared \u9000\u51FA\uFF08code=${outcome.exitCode} signal=${outcome.signal}\uFF09`);
      this.#backoff();
    }, (error) => {
      onEnd();
      if (this.#stopped || fenced) return;
      this.#logger?.warn?.(`easy-remote: cloudflared \u8FDB\u7A0B\u5931\u8D25\uFF08${errorMessage(error)}\uFF09`);
      this.#backoff();
    });
  }
  #startHeartbeat(ownerId, pid, executableName, onLeaseLost) {
    this.#clearHeartbeat();
    this.#heartbeatTimer = setInterval(() => {
      if (this.#stopped || this.#leaseOwnerId !== ownerId) {
        this.#clearHeartbeat();
        return;
      }
      void this.#trackLeaseOp(
        refreshCloudflaredLease({
          stateDir: this.#sharedStateDir,
          token: this.#token,
          ownerId,
          pid,
          executableName
        }).then((ok) => {
          if (!ok) onLeaseLost();
        }).catch((error) => {
          this.#logger?.warn?.(`easy-remote: \u5237\u65B0\u5171\u4EAB cloudflared \u79DF\u7EA6\u5FC3\u8DF3\u5931\u8D25\uFF08${errorMessage(error)}\uFF09`);
        })
      );
    }, LEASE_HEARTBEAT_INTERVAL_MS);
    this.#heartbeatTimer.unref?.();
  }
  #watchFollower() {
    this.#clearFollowerPoll();
    let checking = false;
    this.#followerTimer = setInterval(() => {
      if (this.#stopped) {
        this.#clearFollowerPoll();
        return;
      }
      if (checking) return;
      checking = true;
      void inspectCloudflaredLease({
        stateDir: this.#sharedStateDir,
        token: this.#token
      }).then((info) => {
        checking = false;
        if (this.#stopped) return;
        if (info.active) {
          this.#connected = info.childPid > 0;
          return;
        }
        this.#clearFollowerPoll();
        this.#connected = false;
        this.#logger?.info?.("easy-remote: \u5171\u4EAB cloudflared \u8FDB\u7A0B\u5DF2\u5931\u6548\uFF0C\u6B63\u5728\u63A5\u7BA1\u542F\u52A8\u96A7\u9053");
        void this.#spawnLoop().catch((error) => {
          if (this.#stopped) return;
          this.#logger?.warn?.(`easy-remote: cloudflared \u63A5\u7BA1\u5F02\u5E38\uFF08${errorMessage(error)}\uFF09`);
          this.#backoff();
        });
      }).catch(() => {
        checking = false;
      });
    }, FOLLOWER_POLL_MS);
    this.#followerTimer.unref?.();
  }
  #watch(handle) {
    let ring = "";
    const consume = (stream) => {
      if (stream === void 0 || stream === null) return;
      stream.on("data", (chunk) => {
        if (this.#connected) return;
        ring = (ring + chunk.toString("utf8")).slice(-OUTPUT_RING_BYTES);
        if (CONNECTED_PATTERN.test(ring)) {
          this.#connected = true;
          ring = "";
          this.#logger?.info?.("easy-remote: cloudflared \u5DF2\u8FDE\u63A5 Cloudflare \u8FB9\u7F18");
        }
      });
      stream.on("error", (error) => {
        this.#logger?.warn?.(`easy-remote: cloudflared \u8F93\u51FA\u6D41\u9519\u8BEF\uFF08${errorMessage(error)}\uFF09`);
      });
    };
    consume(handle.stdout);
    consume(handle.stderr);
  }
  #backoff() {
    if (this.#stopped) return;
    const base = Math.min(1e3 * 2 ** Math.min(this.#restarts, 5), MAX_BACKOFF_MS);
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    this.#restarts += 1;
    if (this.#retryTimer !== void 0) clearTimeout(this.#retryTimer);
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = void 0;
      void this.#spawnLoop().catch((error) => {
        if (this.#stopped) return;
        this.#logger?.warn?.(`easy-remote: cloudflared \u76D1\u7763\u5FAA\u73AF\u5F02\u5E38\uFF08${errorMessage(error)}\uFF09`);
        this.#backoff();
      });
    }, delay);
    this.#retryTimer.unref?.();
  }
};

// src/config.js
import { homedir as homedir2 } from "node:os";
import { isAbsolute, join as join4 } from "node:path";
var TUNNEL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
var TUNNEL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function requireAbsolutePath(raw, field) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value === "") throw new Error(`${field} \u5FC5\u586B`);
  const expanded = expandHome(value);
  if (!isAbsolute(expanded)) throw new Error(`${field} \u5FC5\u987B\u662F\u7EDD\u5BF9\u8DEF\u5F84\uFF08\u6216 ~/ \u5F00\u5934\uFF09`);
  return expanded;
}
function normalizeConfig(raw) {
  const config = raw !== null && typeof raw === "object" ? raw : {};
  if (config.enabled !== true) return void 0;
  const publicHostname = normalizePublicHostname(config.publicHostname);
  const issuer = normalizeIssuer(config.teamDomain);
  const audience = requireAudience(config.audience);
  const allowedIdentities = requireAllowedIdentities(config.allowedIdentities);
  const clockSkewSeconds = requireClockSkew(config.clockSkewSeconds);
  let tunnelMode;
  if (config.tunnelMode === "token" || config.tunnelMode === "local") {
    tunnelMode = config.tunnelMode;
  } else {
    throw new Error("tunnelMode \u53EA\u80FD\u662F token \u6216 local");
  }
  if (config.credentialsFile !== void 0 && typeof config.credentialsFile !== "string") {
    throw new Error("credentialsFile \u5FC5\u987B\u662F\u5B57\u7B26\u4E32");
  }
  let tunnelId = "";
  let credentialsFile = "";
  if (tunnelMode === "local") {
    const rawId = typeof config.tunnelId === "string" ? config.tunnelId.trim() : "";
    if (!TUNNEL_ID.test(rawId)) {
      throw new Error("tunnelId \u5FC5\u586B\uFF1Acloudflared Tunnel \u7684 UUID \u6216\u540D\u79F0\uFF081\u201364 \u4F4D\u5B57\u6BCD\u3001\u6570\u5B57\u3001\u4E0B\u5212\u7EBF\u3001\u8FDE\u5B57\u7B26\uFF09");
    }
    tunnelId = rawId;
    const rawCredentials = typeof config.credentialsFile === "string" ? config.credentialsFile.trim() : "";
    if (rawCredentials === "") {
      if (!TUNNEL_UUID.test(rawId)) {
        throw new Error("credentialsFile \u5FC5\u586B\uFF1AtunnelId \u4E0D\u662F UUID \u65F6\u65E0\u6CD5\u63A8\u65AD cloudflared \u7684\u51ED\u636E\u6587\u4EF6\u8DEF\u5F84\uFF08\u901A\u5E38\u4E3A ~/.cloudflared/<UUID>.json\uFF09");
      }
      credentialsFile = join4(homedir2(), ".cloudflared", `${rawId.toLowerCase()}.json`);
    } else {
      credentialsFile = requireAbsolutePath(rawCredentials, "credentialsFile");
    }
  }
  if (config.cloudflaredPath !== void 0 && typeof config.cloudflaredPath !== "string") {
    throw new Error("cloudflaredPath \u5FC5\u987B\u662F\u5B57\u7B26\u4E32");
  }
  const rawExecutable = typeof config.cloudflaredPath === "string" ? config.cloudflaredPath.trim() : "";
  return {
    publicHostname,
    issuer,
    audience,
    allowedIdentities,
    clockSkewSeconds,
    tunnelMode,
    tunnelId,
    credentialsFile,
    cloudflaredPath: rawExecutable === "" ? "" : expandHome(rawExecutable)
  };
}

// src/files.js
import { constants as fsConstants2, promises as fs4 } from "node:fs";
function openReadOnly() {
  return fsConstants2.O_RDONLY | (fsConstants2.O_NONBLOCK ?? 0) | (fsConstants2.O_NOFOLLOW ?? 0);
}
function assertSecureStat(stat) {
  if (process.platform === "win32") return;
  if ((stat.mode & 18) !== 0) {
    throw new Error("\u6587\u4EF6\u6743\u9650\u8FC7\u5BBD\uFF08\u7EC4\u6216\u5176\u4ED6\u7528\u6237\u53EF\u5199\uFF09");
  }
  if (typeof process.getuid === "function") {
    const uid = process.getuid();
    if (stat.uid !== uid && stat.uid !== 0) {
      throw new Error("\u6587\u4EF6\u5C5E\u4E3B\u4E0E\u5F53\u524D\u7528\u6237\u4E0D\u4E00\u81F4");
    }
  }
}
async function openRegularFile(filePath) {
  if (!fsConstants2.O_NOFOLLOW) {
    const linkStat = await fs4.lstat(filePath);
    if (linkStat.isSymbolicLink()) throw new Error("\u4E0D\u80FD\u662F\u7B26\u53F7\u94FE\u63A5");
  }
  let handle;
  try {
    handle = await fs4.open(filePath, openReadOnly());
  } catch (error) {
    if (error?.code === "ELOOP" || error?.code === "EMLINK") throw new Error("\u4E0D\u80FD\u662F\u7B26\u53F7\u94FE\u63A5");
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("\u4E0D\u662F\u666E\u901A\u6587\u4EF6");
    assertSecureStat(stat);
    return { handle, stat };
  } catch (error) {
    await handle.close().catch(() => void 0);
    throw error;
  }
}
async function assertReadableRegularFile(filePath) {
  const { handle } = await openRegularFile(filePath);
  await handle.close();
}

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
      this.#logger?.warn?.("easy-remote: \u521B\u5EFA DSH Peer \u5931\u8D25", error);
      return void 0;
    }
    if (peer?.signal?.aborted) {
      try {
        const pending = peer.dispose();
        Promise.resolve(pending).catch((error) => {
          this.#logger?.warn?.("easy-remote: \u91CA\u653E DSH Peer \u5931\u8D25", error);
        });
      } catch (error) {
        this.#logger?.warn?.("easy-remote: \u91CA\u653E DSH Peer \u5931\u8D25", error);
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
          this.#logger?.warn?.("easy-remote: \u91CA\u653E DSH Peer \u5931\u8D25", error);
        });
      } catch (error) {
        this.#logger?.warn?.("easy-remote: \u91CA\u653E DSH Peer \u5931\u8D25", error);
      }
    }
    for (const socket of entry.sockets) {
      try {
        socket.destroy();
      } catch (error) {
        this.#logger?.warn?.("easy-remote: \u5173\u95ED WebSocket \u5931\u8D25", error);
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
  allowedIdentities: Schema.array(String).default([]).description("\u53EF\u9009\uFF1A\u5141\u8BB8\u7684\u8EAB\u4EFD\uFF08\u5B8C\u6574\u90AE\u7BB1\u3001@\u57DF\u540D\u6216 sub:<subject>\uFF09\u3002\u7559\u7A7A\u65F6\u63A5\u53D7\u8BE5 Access \u5E94\u7528\u5141\u8BB8\u7684\u5168\u90E8\u767B\u5F55\u7528\u6237\u3002"),
  tunnelMode: Schema.union(["token", "local"]).default("token").description("token\uFF1A\u63A7\u5236\u53F0\u521B\u5EFA\u7684 Tunnel + Tunnel Token\uFF1Blocal\uFF1A\u63D2\u4EF6\u751F\u6210 ingress \u914D\u7F6E\u5E76\u6307\u5411 DSH \u5B9E\u9645\u76D1\u542C\u5730\u5740\u3002"),
  tunnelId: Schema.string().default("").description("local \u6A21\u5F0F\u5FC5\u586B\uFF1Acloudflared Tunnel \u7684 UUID \u6216\u540D\u79F0\u3002"),
  credentialsFile: Schema.string().default("").description("local \u6A21\u5F0F\uFF1Acloudflared credentials JSON \u8DEF\u5F84\uFF1B\u7559\u7A7A\u4EC5\u5F53 tunnelId \u662F UUID \u65F6\u9ED8\u8BA4 ~/.cloudflared/<UUID>.json\u3002"),
  cloudflaredPath: Schema.string().default("").description("cloudflared \u53EF\u6267\u884C\u6587\u4EF6\u8DEF\u5F84\uFF1B\u7559\u7A7A\u5219\u4ECE PATH \u67E5\u627E\u3002macOS \u684C\u9762\u542F\u52A8\u5EFA\u8BAE\u586B\u7EDD\u5BF9\u8DEF\u5F84\u3002"),
  clockSkewSeconds: Schema.number().default(30).description("JWT \u7684 exp / nbf / iat \u5141\u8BB8\u7684\u65F6\u949F\u504F\u5DEE\uFF080\u2013120 \u79D2\uFF09\u3002"),
  credentialRevision: Schema.string().default("").description("\u5185\u90E8\u5B57\u6BB5\uFF1A\u8BBE\u7F6E\u9875\u4FDD\u5B58/\u6E05\u9664 Tunnel Token \u65F6\u66F4\u65B0\u4EE5\u89E6\u53D1\u63D2\u4EF6\u91CD\u8F7D\uFF1B\u8BF7\u52FF\u624B\u6539\u3002")
});
var name = "easy-remote";
var INGRESS_SYNC_TIMEOUT_MS = 8e3;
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
  try {
    for (const token of candidateTokens(request.headers)) {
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
    }
  } catch (error) {
    logger?.warn?.("easy-remote: \u9274\u6743 Provider \u5F02\u5E38", error);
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
    throw new Error("easy-remote: \u4EC5\u652F\u6301 DSH webServer \u7684\u660E\u6587\u56DE\u73AF HTTP \u76D1\u542C\uFF1B\u8BF7\u79FB\u9664 DSH \u7684 --tls-cert/--tls-key\uFF0C\u7531 Cloudflare \u8FB9\u7F18\u7EC8\u6B62 TLS");
  }
  const origin = ctx.webServer.getOrigin();
  let originHostname;
  try {
    originHostname = new URL(origin).hostname.toLowerCase();
  } catch {
    throw new Error("easy-remote: webServer.getOrigin() \u8FD4\u56DE\u4E86\u65E0\u6548\u5730\u5740");
  }
  if (!isLoopbackHostname(originHostname)) {
    logger?.warn?.(`easy-remote: DSH \u660E\u6587 HTTP \u76D1\u542C\u5730\u5740\u4E0D\u662F\u56DE\u73AF\u5730\u5740\uFF08${origin}\uFF09\uFF1B\u5EFA\u8BAE\u4EC5\u7ED1\u5B9A 127.0.0.1 \u6216 ::1\u3002`);
  }
  let disposed = false;
  const lifecycleAbort = new AbortController();
  let jwks;
  let peers;
  let tempDir;
  let supervisor;
  let unregisterProvider;
  let tempCleanup = Promise.resolve();
  const removeTempDir = () => {
    const dir = tempDir;
    if (dir === void 0) return tempCleanup;
    tempCleanup = tempCleanup.catch(() => void 0).then(async () => {
      try {
        await fs5.rm(dir, { recursive: true, force: true });
        if (tempDir === dir) tempDir = void 0;
      } catch (error) {
        logger?.warn?.("easy-remote: \u6E05\u7406\u4E34\u65F6\u76EE\u5F55\u5931\u8D25", error);
      }
    });
    return tempCleanup;
  };
  ctx.effect(() => () => {
    disposed = true;
    lifecycleAbort.abort();
    jwks?.stop();
    peers?.dispose();
    if (typeof unregisterProvider === "function") {
      try {
        unregisterProvider();
      } catch (error) {
        logger?.warn?.("easy-remote: \u6CE8\u9500\u9274\u6743 Provider \u5931\u8D25", error);
      }
    }
    if (supervisor !== void 0) return supervisor.stop();
    return removeTempDir();
  }, "easy-remote: lifecycle");
  const probe = await probeTrustedHost(origin, config.publicHostname, { signal: lifecycleAbort.signal });
  if (disposed) return;
  if (probe.verdict === "untrusted") {
    throw new Error(
      `easy-remote: DSH \u5C1A\u672A\u63A5\u53D7\u516C\u7F51\u4E3B\u673A\u540D ${config.publicHostname}\uFF08Host \u6821\u9A8C\u8FD4\u56DE 403\uFF09\u3002\u8BF7\u5728\u63D2\u4EF6\u8BBE\u7F6E\u9875\u91CD\u65B0\u4FDD\u5B58\u5E76\u542F\u7528\uFF08\u4F1A\u81EA\u52A8\u5199\u5165 trustedHosts\uFF09\uFF0C\u6216\u4F7F\u7528 --trusted-host ${config.publicHostname} \u542F\u52A8 dsh\u3002\u672A\u542F\u52A8 Provider \u4E0E\u96A7\u9053\u3002`
    );
  }
  if (probe.verdict === "unknown") {
    if (probe.status >= 200 && probe.status < 400) {
      throw new Error(
        `easy-remote: \u63A2\u6D4B\u53EF\u4FE1\u4E3B\u673A\u540D ${config.publicHostname} \u65F6 DSH \u8FD4\u56DE\u4E86\u610F\u5916\u7684 HTTP ${probe.status}\uFF08\u5E94\u8FD4\u56DE\u672A\u8BA4\u8BC1\u7684 401 \u6216\u62D2\u7EDD\u7684 403\uFF09\u3002\u4E3A\u907F\u514D Host \u6821\u9A8C\u672A\u751F\u6548\u65F6\u66B4\u9732\u96A7\u9053\uFF0C\u5DF2\u62D2\u7EDD\u542F\u7528\u3002`
      );
    }
    logger?.warn?.(
      `easy-remote: \u672A\u80FD\u786E\u8BA4 DSH \u662F\u5426\u63A5\u53D7\u4E3B\u673A\u540D ${config.publicHostname}\uFF08\u63A2\u6D4B\u72B6\u6001 ${probe.status}\uFF09\uFF1B\u7EE7\u7EED\u542F\u7528\uFF0C\u8FDC\u7A0B\u8FD4\u56DE 403 \u65F6\u8BF7\u68C0\u67E5 trustedHosts\u3002`
    );
  }
  jwks = new JwksCache({ issuer: config.issuer, logger });
  const refreshed = await jwks.refresh();
  if (disposed) return;
  if (!refreshed) {
    logger?.warn?.("easy-remote: \u9996\u6B21\u62C9\u53D6 JWKS \u5931\u8D25\uFF1B\u6240\u6709\u8FDC\u7A0B\u8BF7\u6C42\u5C06\u88AB\u62D2\u7EDD\uFF0C\u76F4\u5230\u91CD\u8BD5\u6210\u529F");
  }
  let token;
  if (config.tunnelMode === "token") {
    let credentialToken = "";
    try {
      const hit = await ctx.credentials.resolve(TUNNEL_TOKEN_REF);
      credentialToken = typeof hit?.value === "string" ? hit.value.trim() : "";
    } catch (error) {
      throw new Error("easy-remote: \u8BFB\u53D6 Tunnel Token \u5931\u8D25\uFF08DSH Credentials\uFF09", { cause: error });
    }
    if (disposed) return;
    if (credentialToken === "") {
      throw new Error("easy-remote: \u672A\u914D\u7F6E Tunnel Token\uFF08DSH Credentials\uFF09\u3002\u8BF7\u5728\u63D2\u4EF6\u8BBE\u7F6E\u9875\u70B9\u51FB\u300C\u81EA\u52A8\u914D\u7F6E\u5E76\u542F\u7528\u300D\u91CD\u65B0\u751F\u6210\u3002");
    }
    token = credentialToken;
    try {
      const hit = await ctx.credentials.resolve(CLOUDFLARE_API_TOKEN_REF);
      if (disposed) return;
      const apiToken = typeof hit?.value === "string" ? hit.value.trim() : "";
      if (apiToken === "") {
        logger?.warn?.(
          "easy-remote: \u672A\u914D\u7F6E Cloudflare API Token\uFF08DSH Credentials\uFF09\uFF0C\u8DF3\u8FC7 Tunnel ingress \u81EA\u52A8\u540C\u6B65\uFF1BDSH \u91CD\u542F\u540E\u516C\u7F51\u53EF\u80FD\u4E0D\u53EF\u8FBE\uFF0C\u8BF7\u5728\u63D2\u4EF6\u8BBE\u7F6E\u9875\u91CD\u65B0\u70B9\u51FB\u300C\u81EA\u52A8\u914D\u7F6E\u5E76\u542F\u7528\u300D\u3002"
        );
      } else {
        const status = await syncCloudflareIngress({
          token: apiToken,
          hostname: config.publicHostname,
          service: origin,
          signal: AbortSignal.any([lifecycleAbort.signal, AbortSignal.timeout(INGRESS_SYNC_TIMEOUT_MS)]),
          lockDir: resolveSharedStateDir()
        });
        if (status === "missing") {
          logger?.warn?.(
            `easy-remote: \u672A\u627E\u5230\u4E00\u952E\u914D\u7F6E\u521B\u5EFA\u7684 Tunnel ${tunnelNameFor()}\uFF0C\u8DF3\u8FC7 Tunnel ingress \u81EA\u52A8\u540C\u6B65\uFF1B\u8BF7\u91CD\u65B0\u70B9\u51FB\u300C\u81EA\u52A8\u914D\u7F6E\u5E76\u542F\u7528\u300D\u3002`
          );
        } else if (status === "updated") {
          logger?.info?.(`easy-remote: \u5DF2\u5C06 Tunnel ingress \u7684 ${config.publicHostname} \u6307\u5411\u5F53\u524D DSH \u5730\u5740 ${origin}\u3002`);
        }
      }
    } catch (error) {
      if (disposed) return;
      logger?.warn?.(
        `easy-remote: \u81EA\u52A8\u540C\u6B65 Tunnel ingress \u5931\u8D25\uFF08${errorMessage(error)}\uFF09\uFF1B\u5C06\u7EE7\u7EED\u542F\u52A8 cloudflared\uFF0C\u516C\u7F51\u4E0D\u53EF\u8FBE\u65F6\u8BF7\u91CD\u65B0\u70B9\u51FB\u300C\u81EA\u52A8\u914D\u7F6E\u5E76\u542F\u7528\u300D\u3002`
      );
    }
    if (disposed) return;
  } else {
    try {
      await assertReadableRegularFile(config.credentialsFile);
    } catch (error) {
      throw new Error(`easy-remote: \u65E0\u6CD5\u8BFB\u53D6 credentialsFile\uFF08${config.credentialsFile}\uFF09`, { cause: error });
    }
    if (disposed) return;
  }
  try {
    await resolveCloudflaredExecutable(ctx.subprocess, config.cloudflaredPath);
  } catch (error) {
    throw new Error(
      "easy-remote: \u627E\u4E0D\u5230 cloudflared \u53EF\u6267\u884C\u6587\u4EF6\u3002\u8BF7\u5B89\u88C5 cloudflared\uFF08\u5982 brew install cloudflared\uFF09\uFF0C\u5E76\u786E\u8BA4\u5176\u5728 PATH \u6216\u5E38\u89C1\u5B89\u88C5\u4F4D\u7F6E\uFF08/opt/homebrew/bin/cloudflared\u3001/usr/local/bin/cloudflared\uFF09\u3002",
      { cause: error }
    );
  }
  if (disposed) return;
  let configPath;
  try {
    tempDir = await fs5.mkdtemp(join5(tmpdir(), "dsh-easy-remote-"));
    if (disposed) {
      await removeTempDir();
      return;
    }
    await fs5.chmod(tempDir, 448);
    if (disposed) {
      await removeTempDir();
      return;
    }
    if (config.tunnelMode === "local") {
      configPath = join5(tempDir, "config.yml");
      await fs5.writeFile(
        configPath,
        buildIngressConfig({
          tunnelId: config.tunnelId,
          credentialsFile: config.credentialsFile,
          publicHostname: config.publicHostname,
          origin
        }),
        { mode: 384 }
      );
      await fs5.chmod(configPath, 384);
      if (disposed) {
        await removeTempDir();
        return;
      }
    }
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
      config,
      token,
      tempDir,
      configPath,
      sharedStateDir: resolveSharedStateDir()
    });
    supervisor.start();
  } catch (error) {
    await removeTempDir();
    if (disposed) return;
    throw new Error(`easy-remote: \u65E0\u6CD5\u51C6\u5907 cloudflared \u4E34\u65F6\u914D\u7F6E\uFF08${errorMessage(error)}\uFF09`, { cause: error });
  }
  logger?.info?.(`easy-remote: \u5DF2\u542F\u7528\uFF08\u4E3B\u673A\u540D ${config.publicHostname}\uFF0C\u96A7\u9053\u6A21\u5F0F ${config.tunnelMode}\uFF09`);
}
export {
  Config,
  apply,
  assertReadableRegularFile,
  authenticateRequest,
  candidateTokens,
  inject,
  name
};
