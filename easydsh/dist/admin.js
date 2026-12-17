/* dsh-cloudflare-remote 0.2.0 | MIT | bundles @deepseek-ai/schemastery (MIT) */

// src/admin.js
import { randomUUID } from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import { isAbsolute as isAbsolute2 } from "node:path";

// src/config.js
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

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

// src/access-jwt.js
var MAX_JWKS_BYTES = 64 * 1024;
var EMAIL_ENTRY = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
var DOMAIN_ENTRY = /^@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
var SUB_ENTRY = /^sub:\S+$/;
function normalizeIssuer(raw) {
  let value = String(raw ?? "").trim();
  if (value === "") throw new Error("teamDomain \u5FC5\u586B\uFF0C\u4F8B\u5982 https://your-team.cloudflareaccess.com");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value}`;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("teamDomain \u5FC5\u987B\u662F\u6709\u6548\u7684 https \u5730\u5740");
  }
  if (url.protocol !== "https:") throw new Error("teamDomain \u5FC5\u987B\u4F7F\u7528 https");
  if (url.username !== "" || url.password !== "") throw new Error("teamDomain \u4E0D\u80FD\u5305\u542B\u7528\u6237\u540D\u6216\u5BC6\u7801");
  if (!url.hostname.includes(".")) throw new Error("teamDomain \u5FC5\u987B\u662F\u5B8C\u6574\u57DF\u540D\uFF08\u4F8B\u5982 your-team.cloudflareaccess.com\uFF09");
  return url.origin;
}
function isAllowedIdentityEntry(entry) {
  return typeof entry === "string" && (EMAIL_ENTRY.test(entry) || DOMAIN_ENTRY.test(entry) || SUB_ENTRY.test(entry));
}

// src/config.js
var TUNNEL_TOKEN_REF = "CLOUDFLARE_TUNNEL_TOKEN";
var Config = Schema.object({
  enabled: Schema.boolean().default(false).description("\u662F\u5426\u542F\u7528 Cloudflare Access \u8FDC\u7A0B\u8BBF\u95EE\uFF1B\u9ED8\u8BA4\u5173\u95ED\uFF0C\u5173\u95ED\u65F6\u4E0D\u6CE8\u518C\u4EFB\u4F55\u4E1C\u897F\u4E5F\u4E0D\u542F\u52A8 cloudflared\u3002"),
  publicHostname: Schema.string().default("").description("\u516C\u7F51\u4E3B\u673A\u540D\uFF08\u88F8\u4E3B\u673A\u540D\uFF0C\u5982 dsh.example.com\uFF1B\u4E0D\u542B\u534F\u8BAE\u3001\u7AEF\u53E3\u3001\u8DEF\u5F84\uFF09\u3002"),
  teamDomain: Schema.string().default("").description("Cloudflare Zero Trust \u56E2\u961F\u57DF\uFF0C\u5982 https://your-team.cloudflareaccess.com\uFF08\u53EF\u7701 https://\uFF09\u3002"),
  audience: Schema.string().default("").description("Access \u5E94\u7528\u7684 Application Audience (AUD) Tag\u3002"),
  allowedIdentities: Schema.array(String).default([]).description("\u5141\u8BB8\u7684\u8EAB\u4EFD\uFF1A\u5B8C\u6574\u90AE\u7BB1\u3001@\u57DF\u540D\uFF0C\u6216 sub:<subject>\uFF08\u7528\u6237 token\uFF09\uFF1B\u81F3\u5C11\u4E00\u9879\u3002Access service token \u4E0D\u652F\u6301\u3002"),
  tunnelMode: Schema.union(["token", "local"]).default("token").description("token\uFF1A\u63A7\u5236\u53F0\u521B\u5EFA\u7684 Tunnel + Tunnel Token\uFF1Blocal\uFF1A\u63D2\u4EF6\u751F\u6210 ingress \u914D\u7F6E\u5E76\u6307\u5411 DSH \u5B9E\u9645\u76D1\u542C\u5730\u5740\u3002"),
  tunnelTokenFile: Schema.string().default("").description("\u53EF\u9009\uFF08\u65E7\u65B9\u5F0F\uFF09\uFF1A\u4FDD\u5B58 Tunnel token \u7684\u6587\u4EF6\u8DEF\u5F84\uFF08\u7EDD\u5BF9\u8DEF\u5F84\uFF0C\u6743\u9650 0600\uFF09\uFF1B\u4E00\u822C\u8BF7\u6539\u7528\u8BBE\u7F6E\u9875\u4FDD\u5B58\u7684 Tunnel Token\u3002"),
  tunnelId: Schema.string().default("").description("local \u6A21\u5F0F\u5FC5\u586B\uFF1Acloudflared Tunnel \u7684 UUID \u6216\u540D\u79F0\u3002"),
  credentialsFile: Schema.string().default("").description("local \u6A21\u5F0F\uFF1Acloudflared credentials JSON \u8DEF\u5F84\uFF1B\u7559\u7A7A\u4EC5\u5F53 tunnelId \u662F UUID \u65F6\u9ED8\u8BA4 ~/.cloudflared/<UUID>.json\u3002"),
  cloudflaredPath: Schema.string().default("").description("cloudflared \u53EF\u6267\u884C\u6587\u4EF6\u8DEF\u5F84\uFF1B\u7559\u7A7A\u5219\u4ECE PATH \u67E5\u627E\u3002macOS \u684C\u9762\u542F\u52A8\u5EFA\u8BAE\u586B\u7EDD\u5BF9\u8DEF\u5F84\u3002"),
  clockSkewSeconds: Schema.number().default(30).description("JWT \u7684 exp / nbf / iat \u5141\u8BB8\u7684\u65F6\u949F\u504F\u5DEE\uFF080\u2013120 \u79D2\uFF09\u3002"),
  credentialRevision: Schema.string().default("").description("\u5185\u90E8\u5B57\u6BB5\uFF1A\u8BBE\u7F6E\u9875\u4FDD\u5B58/\u6E05\u9664 Tunnel Token \u65F6\u66F4\u65B0\u4EE5\u89E6\u53D1\u63D2\u4EF6\u91CD\u8F7D\uFF1B\u8BF7\u52FF\u624B\u6539\u3002")
});
var MAX_TIMER_SAFE_SECONDS = 120;
var TUNNEL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
var TUNNEL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function expandHome(value) {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}
function normalizePublicHostname(raw) {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "") throw new Error("publicHostname \u5FC5\u586B\uFF08\u4F8B\u5982 dsh.example.com\uFF09");
  if (value.includes("://") || /[\s/?#@*]/.test(value)) {
    throw new Error("publicHostname \u5FC5\u987B\u662F\u4E0D\u5E26\u534F\u8BAE\u3001\u7AEF\u53E3\u3001\u8DEF\u5F84\u7684\u88F8\u4E3B\u673A\u540D");
  }
  let url;
  try {
    url = new URL(`http://${value}`);
  } catch {
    throw new Error("publicHostname \u4E0D\u662F\u6709\u6548\u7684\u4E3B\u673A\u540D");
  }
  if (url.port !== "") throw new Error("publicHostname \u5FC5\u987B\u662F\u4E0D\u5E26\u7AEF\u53E3\u3001\u8DEF\u5F84\u7684\u88F8\u4E3B\u673A\u540D");
  if (url.host !== value) throw new Error("publicHostname \u5FC5\u987B\u662F\u4E0D\u5E26\u7AEF\u53E3\u3001\u8DEF\u5F84\u7684\u88F8\u4E3B\u673A\u540D");
  const hostname = url.hostname;
  if (hostname.includes(":") || /^\d+(?:\.\d+){3}$/.test(hostname)) {
    throw new Error("publicHostname \u5FC5\u987B\u662F DNS \u57DF\u540D\uFF0C\u4E0D\u80FD\u662F IP \u5730\u5740");
  }
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    throw new Error("publicHostname \u4E0D\u80FD\u662F loopback \u4E3B\u673A\u540D");
  }
  if (!hostname.includes(".") || hostname.endsWith(".")) {
    throw new Error("publicHostname \u5FC5\u987B\u662F\u5E26\u70B9\u7684\u5B8C\u6574\u57DF\u540D\uFF08\u4F8B\u5982 dsh.example.com\uFF09");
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
    const value = typeof item === "string" ? item.trim() : "";
    if (value === "") continue;
    if (!isAllowedIdentityEntry(value)) {
      throw new Error(`allowedIdentities \u9879 ${JSON.stringify(value)} \u65E0\u6548\uFF1A\u5E94\u4E3A\u5B8C\u6574\u90AE\u7BB1\u3001@\u57DF\u540D \u6216 sub:<subject>`);
    }
    if (!identities.includes(value)) identities.push(value);
  }
  if (identities.length === 0) {
    throw new Error("allowedIdentities \u81F3\u5C11\u9700\u8981\u4E00\u9879\uFF08\u5B8C\u6574\u90AE\u7BB1\u3001@\u57DF\u540D \u6216 sub:<subject>\uFF09");
  }
  return identities;
}
function requireClockSkew(raw) {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > MAX_TIMER_SAFE_SECONDS) {
    throw new Error("clockSkewSeconds \u5FC5\u987B\u662F 0\u2013120 \u4E4B\u95F4\u7684\u6570\u5B57");
  }
  return raw;
}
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
  let tunnelTokenFile = "";
  let tunnelId = "";
  let credentialsFile = "";
  if (tunnelMode === "token") {
    const rawTokenFile = typeof config.tunnelTokenFile === "string" ? config.tunnelTokenFile.trim() : "";
    tunnelTokenFile = rawTokenFile === "" ? "" : requireAbsolutePath(rawTokenFile, "tunnelTokenFile");
  } else {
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
      credentialsFile = join(homedir(), ".cloudflared", `${rawId.toLowerCase()}.json`);
    } else {
      credentialsFile = requireAbsolutePath(rawCredentials, "credentialsFile");
    }
  }
  const rawExecutable = typeof config.cloudflaredPath === "string" ? config.cloudflaredPath.trim() : "";
  return {
    publicHostname,
    issuer,
    audience,
    allowedIdentities,
    clockSkewSeconds,
    tunnelMode,
    tunnelTokenFile,
    tunnelId,
    credentialsFile,
    cloudflaredPath: rawExecutable
  };
}

// src/admin.js
var name = "cloudflare-remote-admin";
var inject = ["webServer", "configEditor", "credentials"];
var API_PREFIX = "/cloudflare-remote/api";
var MAX_BODY_BYTES = 64 * 1024;
var MAX_TOKEN_LENGTH = 16 * 1024;
var AdminError = class extends Error {
  constructor(message, statusCode = 400, code = "invalid-request", extra2 = {}) {
    super(message);
    this.name = "AdminError";
    this.statusCode = statusCode;
    this.code = code;
    Object.assign(this, extra2);
  }
};
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
function isOwnerPeer(peer) {
  return peer !== null && typeof peer === "object" && peer.principal?.kind === "owner";
}
function isViaCloudflare(headers, publicHostname = "") {
  const h = isRecord(headers) ? headers : {};
  if (h["cf-ray"] !== void 0 || h["cf-connecting-ip"] !== void 0 || h["cf-access-jwt-assertion"] !== void 0) return true;
  const host = typeof h.host === "string" ? h.host.trim().toLowerCase() : "";
  const name2 = typeof publicHostname === "string" ? publicHostname.trim().toLowerCase() : "";
  return name2 !== "" && (host === name2 || host.startsWith(`${name2}:`));
}
function isPublicHostTrusted(trustedHosts, publicHostname) {
  const target = typeof publicHostname === "string" ? publicHostname.trim().toLowerCase() : "";
  if (target === "" || !Array.isArray(trustedHosts)) return false;
  let hostUrl;
  try {
    hostUrl = new URL(`http://${target}`);
  } catch {
    return false;
  }
  if (hostUrl.hostname !== target) return false;
  return trustedHosts.some((entry) => {
    if (typeof entry !== "string") return false;
    let entryUrl;
    try {
      entryUrl = new URL(`http://${entry.trim()}`);
    } catch {
      return false;
    }
    if (entryUrl.username !== "" || entryUrl.password !== "" || entryUrl.pathname !== "/" || entryUrl.search !== "" || entryUrl.hash !== "") return false;
    let alternate;
    try {
      alternate = new URL(`${entryUrl.protocol === "http:" ? "https:" : "http:"}//${entry.trim()}`);
    } catch {
      return false;
    }
    const hasExplicitPort = entryUrl.port !== "" || alternate.port !== "";
    return hasExplicitPort ? entryUrl.host === hostUrl.host : entryUrl.hostname === hostUrl.hostname;
  });
}
function projectConfig(source) {
  const src = isRecord(source) ? source : {};
  const string = (key) => typeof src[key] === "string" ? src[key] : "";
  const allowedIdentities = Array.isArray(src.allowedIdentities) ? src.allowedIdentities.filter((item) => typeof item === "string").map((item) => item.trim()).filter(Boolean) : [];
  return {
    enabled: src.enabled === true,
    publicHostname: string("publicHostname"),
    teamDomain: string("teamDomain"),
    audience: string("audience"),
    allowedIdentities,
    tunnelMode: src.tunnelMode === "local" ? "local" : "token",
    tunnelId: string("tunnelId"),
    credentialsFile: string("credentialsFile"),
    cloudflaredPath: string("cloudflaredPath"),
    clockSkewSeconds: typeof src.clockSkewSeconds === "number" && Number.isFinite(src.clockSkewSeconds) ? src.clockSkewSeconds : 30
  };
}
function sanitizeUiConfig(input) {
  if (!isRecord(input)) throw new AdminError("config \u5FC5\u987B\u662F\u5BF9\u8C61", 400, "invalid-config");
  if (typeof input.enabled !== "boolean") throw new AdminError("enabled \u5FC5\u987B\u662F\u5E03\u5C14\u503C", 400, "invalid-config");
  const strings = ["publicHostname", "teamDomain", "audience", "tunnelId", "credentialsFile", "cloudflaredPath"];
  for (const key of strings) {
    if (input[key] !== void 0 && typeof input[key] !== "string") {
      throw new AdminError(`${key} \u5FC5\u987B\u662F\u5B57\u7B26\u4E32`, 400, "invalid-config");
    }
  }
  if (!Array.isArray(input.allowedIdentities) || input.allowedIdentities.some((item) => typeof item !== "string")) {
    throw new AdminError("allowedIdentities \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u6570\u7EC4", 400, "invalid-config");
  }
  if (input.tunnelMode !== void 0 && input.tunnelMode !== "token" && input.tunnelMode !== "local") {
    throw new AdminError("tunnelMode \u53EA\u80FD\u662F token \u6216 local", 400, "invalid-config");
  }
  const skew = input.clockSkewSeconds === void 0 ? 30 : input.clockSkewSeconds;
  if (typeof skew !== "number" || !Number.isFinite(skew)) throw new AdminError("clockSkewSeconds \u5FC5\u987B\u662F\u6570\u5B57", 400, "invalid-config");
  return {
    enabled: input.enabled,
    publicHostname: typeof input.publicHostname === "string" ? input.publicHostname.trim() : "",
    teamDomain: typeof input.teamDomain === "string" ? input.teamDomain.trim() : "",
    audience: typeof input.audience === "string" ? input.audience.trim() : "",
    allowedIdentities: [...new Set(input.allowedIdentities.map((item) => item.trim()).filter(Boolean))],
    tunnelMode: input.tunnelMode === "local" ? "local" : "token",
    tunnelId: typeof input.tunnelId === "string" ? input.tunnelId.trim() : "",
    credentialsFile: typeof input.credentialsFile === "string" ? input.credentialsFile.trim() : "",
    cloudflaredPath: typeof input.cloudflaredPath === "string" ? input.cloudflaredPath.trim() : "",
    clockSkewSeconds: skew
  };
}
function entryConfig(entry) {
  if (entry === void 0) return {};
  const effective = entry.fiber?.effectiveConfig;
  if (isRecord(effective)) return effective;
  return isRecord(entry.options?.config) ? entry.options.config : {};
}
function rawConfig(entry) {
  return isRecord(entry?.options?.config) ? entry.options.config : {};
}
function effectiveTrustedHosts(connection) {
  const value = connection?.fiber?.effectiveConfig?.trustedHosts;
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : void 0;
}
function findEntries(ctx) {
  let entries = [];
  try {
    entries = ctx.configEditor.entries();
  } catch {
    entries = [];
  }
  const main = entries.find((entry) => entry.options?.id === "cloudflare-remote" && entry.options?.name === "dsh-cloudflare-remote") ?? entries.find((entry) => entry.options?.id === "cloudflare-remote");
  const connection = entries.find((entry) => entry.options?.id === "connection" && entry.options?.name === "@deepseek-ai/dsh-client-connection") ?? entries.find((entry) => entry.options?.id === "connection");
  return { main, connection };
}
async function readableNonEmptyFile(path) {
  if (typeof path !== "string" || path.trim() === "") return false;
  const expanded = expandHome(path.trim());
  if (!isAbsolute2(expanded)) return false;
  try {
    const stat = await fs.stat(expanded);
    if (!stat.isFile()) return false;
    await fs.access(expanded, fsConstants.R_OK);
    return (await fs.readFile(expanded, "utf8")).trim() !== "";
  } catch {
    return false;
  }
}
function sourceFromDescribe(info) {
  if (info?.configured !== true) return null;
  if (info.source === "file") return "stored";
  return typeof info.source === "string" && info.source !== "" ? info.source : "env";
}
async function getTokenState(credentials, tunnelTokenFile = "") {
  let info;
  try {
    info = await credentials.describe(TUNNEL_TOKEN_REF);
  } catch (error) {
    throw new AdminError(`\u8BFB\u53D6 DSH Credentials \u5931\u8D25\uFF1A${errorMessage(error)}`, 500, "credentials-error");
  }
  const described = sourceFromDescribe(info);
  if (described !== null) return { tokenConfigured: true, tokenSource: described };
  const fileOk = await readableNonEmptyFile(tunnelTokenFile);
  return fileOk ? { tokenConfigured: true, tokenSource: "token-file" } : { tokenConfigured: false, tokenSource: null };
}
async function describeState(ctx, headers) {
  const { main, connection } = findEntries(ctx);
  if (main === void 0) throw new AdminError("\u627E\u4E0D\u5230 cloudflare-remote \u914D\u7F6E\u884C\uFF08\u63D2\u4EF6\u672A\u5B89\u88C5\u6216\u672A\u6B63\u786E\u52A0\u8F7D\uFF09", 404, "missing-entry");
  const effective = entryConfig(main);
  const config = projectConfig(effective);
  const token = await getTokenState(ctx.credentials, typeof effective.tunnelTokenFile === "string" ? effective.tunnelTokenFile : "");
  const trusted = effectiveTrustedHosts(connection);
  const hostTrusted = isPublicHostTrusted(trusted, config.publicHostname);
  const viaCloudflare = headers === void 0 ? false : isViaCloudflare(headers, config.publicHostname);
  return {
    ok: true,
    config,
    tokenConfigured: token.tokenConfigured,
    tokenSource: token.tokenSource,
    hostTrusted,
    viaCloudflare,
    canSave: !viaCloudflare,
    localOrigin: ctx.webServer.getOrigin()
  };
}
async function readJsonBody(req) {
  const contentType = req.headers["content-type"] ?? "";
  if (!/^application\/json(?:\s*;|$)/i.test(String(contentType))) {
    throw new AdminError("Content-Type \u5FC5\u987B\u662F application/json", 415, "unsupported-media-type");
  }
  let size = 0;
  let tooLarge = false;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      tooLarge = true;
      continue;
    }
    chunks.push(chunk);
  }
  if (tooLarge) throw new AdminError("\u8BF7\u6C42\u4F53\u8FC7\u5927\uFF08\u4E0A\u9650 64 KiB\uFF09", 413, "body-too-large");
  if (size === 0) throw new AdminError("\u8BF7\u6C42\u4F53\u4E3A\u7A7A", 400, "invalid-json");
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new AdminError("\u8BF7\u6C42\u4F53\u4E0D\u662F\u6709\u6548 JSON", 400, "invalid-json");
  }
  if (!isRecord(parsed)) throw new AdminError("\u8BF7\u6C42\u4F53\u5FC5\u987B\u662F JSON \u5BF9\u8C61", 400, "invalid-json");
  return parsed;
}
var saveQueues = /* @__PURE__ */ new WeakMap();
async function saveConfig(ctx, headers, body) {
  const previous = saveQueues.get(ctx) ?? Promise.resolve();
  const current = previous.catch(() => {
  }).then(() => saveConfigLocked(ctx, headers, body));
  saveQueues.set(ctx, current.catch(() => {
  }));
  return current;
}
async function saveConfigLocked(ctx, headers, body) {
  const { main, connection } = findEntries(ctx);
  if (main === void 0) throw new AdminError("\u627E\u4E0D\u5230 cloudflare-remote \u914D\u7F6E\u884C\uFF08\u63D2\u4EF6\u672A\u5B89\u88C5\u6216\u672A\u6B63\u786E\u52A0\u8F7D\uFF09", 404, "missing-entry");
  const effective = entryConfig(main);
  const current = projectConfig(effective);
  if (isViaCloudflare(headers, current.publicHostname)) {
    throw new AdminError("\u6B63\u5728\u7ECF Cloudflare \u516C\u7F51\u8BBF\u95EE\uFF1A\u4FDD\u5B58\u4F1A\u91CD\u542F\u96A7\u9053\u5E76\u65AD\u5F00\u5F53\u524D\u8FDE\u63A5\uFF0C\u6B64\u5904\u53EA\u8BFB\u3002\u8BF7\u5728\u672C\u673A DSH \u9875\u9762\uFF08localOrigin\uFF09\u7684 Plugins \u914D\u7F6E\u9875\u4FEE\u6539\u5E76\u4FDD\u5B58\u3002", 403, "remote-save-disabled");
  }
  if (!isRecord(body)) throw new AdminError("\u8BF7\u6C42\u4F53\u5FC5\u987B\u662F JSON \u5BF9\u8C61", 400, "invalid-json");
  const patch = sanitizeUiConfig(body.config);
  if (body.tunnelToken !== void 0 && typeof body.tunnelToken !== "string") throw new AdminError("tunnelToken \u5FC5\u987B\u662F\u5B57\u7B26\u4E32", 400, "invalid-config");
  const tunnelToken = typeof body.tunnelToken === "string" ? body.tunnelToken.trim() : "";
  if (typeof body.tunnelToken === "string" && body.tunnelToken !== "" && tunnelToken === "") throw new AdminError("tunnelToken \u4E0D\u80FD\u53EA\u5305\u542B\u7A7A\u767D", 400, "invalid-config");
  if (tunnelToken.length > MAX_TOKEN_LENGTH) throw new AdminError("tunnelToken \u8FC7\u957F", 400, "invalid-config");
  if (tunnelToken !== "" && /\s/.test(tunnelToken)) throw new AdminError("tunnelToken \u4E0D\u80FD\u5305\u542B\u7A7A\u767D\u5B57\u7B26", 400, "invalid-config");
  const clearTunnelToken = body.clearTunnelToken === true;
  if (clearTunnelToken && tunnelToken !== "") throw new AdminError("\u4E0D\u80FD\u540C\u65F6\u8BBE\u7F6E\u548C\u6E05\u9664 Tunnel Token", 400, "invalid-config");
  const tokenAction = tunnelToken !== "" ? "set" : clearTunnelToken ? "clear" : "none";
  let tokenState;
  try {
    tokenState = await getTokenState(ctx.credentials, typeof effective.tunnelTokenFile === "string" ? effective.tunnelTokenFile : "");
  } catch (error) {
    if (error instanceof AdminError) throw error;
    throw new AdminError(`\u8BFB\u53D6 DSH Credentials \u5931\u8D25\uFF1A${errorMessage(error)}`, 500, "credentials-error");
  }
  if (tokenAction === "clear" && tokenState.tokenSource !== "stored") {
    throw new AdminError("\u53EA\u6709\u4FDD\u5B58\u5728 DSH Credentials \u4E2D\u7684 Tunnel Token \u624D\u80FD\u5728\u8FD9\u91CC\u6E05\u9664\uFF1B\u5F53\u524D\u6765\u6E90\u65E0\u6CD5\u5728\u754C\u9762\u6E05\u9664\u3002", 400, "token-not-stored");
  }
  let normalized;
  try {
    normalized = normalizeConfig({
      ...current,
      ...patch,
      // The form does not edit this legacy fallback, but the preflight must
      // know whether a token file can still supply the token after a clear.
      tunnelTokenFile: typeof effective.tunnelTokenFile === "string" ? effective.tunnelTokenFile : ""
    });
  } catch (error) {
    throw new AdminError(errorMessage(error), 400, "invalid-config");
  }
  if (normalized !== void 0 && normalized.tunnelMode === "token") {
    let available = tokenAction === "set" ? true : tokenAction === "clear" ? false : tokenState.tokenConfigured;
    if (!available) {
      available = await readableNonEmptyFile(normalized.tunnelTokenFile);
      if (!available) {
        throw new AdminError("Tunnel Token \u4E0D\u53EF\u7528\uFF1A\u8BF7\u5728\u8BBE\u7F6E\u9875\u586B\u5199\u5E76\u4FDD\u5B58 Tunnel Token\uFF0C\u6216\u5148\u5728 tunnelTokenFile \u63D0\u4F9B\u53EF\u8BFB\u7684\u975E\u7A7A\u6587\u4EF6\u3002", 400, "token-missing");
      }
    }
  }
  let oldStoredToken;
  if (tokenState.tokenSource === "stored") {
    try {
      const hit = await ctx.credentials.resolve(TUNNEL_TOKEN_REF);
      oldStoredToken = typeof hit?.value === "string" ? hit.value : void 0;
    } catch {
      oldStoredToken = void 0;
    }
    if (oldStoredToken === void 0) throw new AdminError("\u65E0\u6CD5\u8BFB\u53D6\u5DF2\u4FDD\u5B58\u7684 Tunnel Token\uFF0C\u4E0D\u80FD\u5B89\u5168\u4FEE\u6539", 500, "credentials-error");
  }
  const trustedBefore = effectiveTrustedHosts(connection);
  const needTrust = patch.enabled && patch.publicHostname !== "" && !isPublicHostTrusted(trustedBefore, patch.publicHostname);
  if (needTrust) {
    if (connection === void 0) {
      throw new AdminError("\u627E\u4E0D\u5230 connection \u914D\u7F6E\u884C\uFF0C\u65E0\u6CD5\u81EA\u52A8\u628A\u516C\u7F51\u4E3B\u673A\u540D\u52A0\u5165 trustedHosts\u3002\u8BF7\u786E\u8BA4 @deepseek-ai/dsh-client-connection \u5DF2\u52A0\u8F7D\u3002", 409, "connection-missing");
    }
    if (!Array.isArray(trustedBefore)) {
      throw new AdminError("\u65E0\u6CD5\u8BFB\u53D6 connection \u7684 trustedHosts\uFF08connection \u884C\u672A\u6FC0\u6D3B\u6216\u683C\u5F0F\u672A\u77E5\uFF09\uFF0C\u4E0D\u80FD\u81EA\u52A8\u52A0\u5165\u516C\u7F51\u4E3B\u673A\u540D\u3002", 409, "trusted-hosts-unavailable");
    }
  }
  const oldConnectionRaw = needTrust ? structuredClone(rawConfig(connection)) : void 0;
  let credentialChanged = false;
  let connectionChanged = false;
  try {
    if (tokenAction === "set") {
      await ctx.credentials.set(TUNNEL_TOKEN_REF, tunnelToken);
      credentialChanged = true;
    } else if (tokenAction === "clear") {
      await ctx.credentials.unset(TUNNEL_TOKEN_REF);
      credentialChanged = true;
    }
    if (needTrust) {
      await ctx.configEditor.edit(connection, (currentConnection) => ({
        ...currentConnection,
        trustedHosts: [...trustedBefore, patch.publicHostname]
      }));
      connectionChanged = true;
    }
    const finalPatch = { ...patch };
    if (tokenAction !== "none") finalPatch.credentialRevision = randomUUID();
    await ctx.configEditor.editRow(main, (currentMain) => ({ ...currentMain, ...finalPatch }));
  } catch (error) {
    const rollbackErrors = [];
    if (connectionChanged && oldConnectionRaw !== void 0) {
      try {
        await ctx.configEditor.edit(connection, () => oldConnectionRaw);
      } catch (rollbackError) {
        rollbackErrors.push(`connection.trustedHosts: ${errorMessage(rollbackError)}`);
      }
    }
    if (credentialChanged) {
      try {
        if (oldStoredToken !== void 0) await ctx.credentials.set(TUNNEL_TOKEN_REF, oldStoredToken);
        else await ctx.credentials.unset(TUNNEL_TOKEN_REF);
      } catch (rollbackError) {
        rollbackErrors.push(`credentials: ${errorMessage(rollbackError)}`);
      }
    }
    if (credentialChanged) {
      try {
        await ctx.configEditor.editRow(main, (currentMain) => ({ ...currentMain, credentialRevision: randomUUID() }));
      } catch (rollbackError) {
        rollbackErrors.push(`reload: ${errorMessage(rollbackError)}`);
      }
    }
    if (rollbackErrors.length > 0) {
      throw new AdminError(
        `\u4FDD\u5B58\u5931\u8D25\uFF0C\u4E14\u8865\u507F\u672A\u5B8C\u5168\u6210\u529F\uFF1A${errorMessage(error)}\uFF1B${rollbackErrors.join("\uFF1B")}`,
        500,
        "partial-save",
        { partial: true, partialDetails: rollbackErrors }
      );
    }
    if (error instanceof AdminError) throw error;
    throw new AdminError(errorMessage(error), 400, "save-failed");
  }
  return describeState(ctx, headers);
}
function sendJson(res, statusCode, payload, extraHeaders) {
  if (res.headersSent || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
    ...extraHeaders ?? {}
  });
  res.end(body);
}
async function handleApi(ctx, req, res, peer) {
  try {
    if (!isOwnerPeer(peer)) throw new AdminError("\u53EA\u6709 DSH owner \u624D\u80FD\u8BFB\u53D6\u6216\u4FEE\u6539\u6B64\u914D\u7F6E", 403, "owner-only");
    const url = new URL(req.url ?? "/", "http://localhost");
    const sub = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) : url.pathname;
    if (sub !== "/config") {
      sendJson(res, 404, { ok: false, code: "not-found", error: "\u672A\u627E\u5230\u8BE5\u63A5\u53E3" });
      return;
    }
    if (req.method === "GET") {
      sendJson(res, 200, await describeState(ctx, req.headers));
      return;
    }
    if (req.method === "POST") {
      const body = await readJsonBody(req);
      sendJson(res, 200, await saveConfig(ctx, req.headers, body));
      return;
    }
    sendJson(res, 405, { ok: false, code: "method-not-allowed", error: "\u53EA\u652F\u6301 GET \u548C POST" }, { allow: "GET, POST" });
  } catch (error) {
    if (error instanceof AdminError) {
      const payload = { ok: false, code: error.code, error: error.message };
      if (error.partial === true) {
        payload.partial = true;
        payload.partialDetails = error.partialDetails;
      }
      sendJson(res, error.statusCode, payload);
      return;
    }
    ctx.logger?.warn?.("cloudflare-remote: \u914D\u7F6E\u63A5\u53E3\u5185\u90E8\u9519\u8BEF", error);
    sendJson(res, 500, { ok: false, code: "internal", error: "\u914D\u7F6E\u63A5\u53E3\u5185\u90E8\u9519\u8BEF" });
  }
}
function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: "prefix",
    path: API_PREFIX,
    auth: "required",
    handler: (req, res, peer) => handleApi(ctx, req, res, peer)
  }), "cloudflare-remote: admin api");
}
export {
  API_PREFIX,
  apply,
  getTokenState,
  handleApi,
  inject,
  isOwnerPeer,
  isPublicHostTrusted,
  isViaCloudflare,
  name,
  projectConfig,
  sanitizeUiConfig,
  saveConfig
};
