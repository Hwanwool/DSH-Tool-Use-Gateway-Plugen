import { GatewayError } from "./errors.mjs";

// Templates are command lines, not shell script. Only whitespace splitting,
// whole-token double quotes, {exe}, <name>, and a final <name...> are grammar.
export function tokenizeTemplate(template) {
  if (typeof template !== "string" || !template.trim() || template.length > 16384 || /[\0\r\n]/.test(template)) {
    throw new GatewayError("EXAMPLE_TEMPLATE_INVALID", "范例模板必须是非空单行字符串");
  }
  const out = [];
  let cur = "", quoted = false, active = false;
  const flush = () => { if (active) { out.push(cur); cur = ""; active = false; } };
  for (let i = 0; i < template.length; i++) {
    const c = template[i];
    if (c === '"') {
      if (!quoted && active) throw new GatewayError("EXAMPLE_TEMPLATE_INVALID", "范例模板只允许整 token 双引号");
      if (quoted) { quoted = false; active = true; }
      else { quoted = true; active = true; }
    } else if (/\s/.test(c) && !quoted) {
      flush();
    } else {
      if (!active) active = true;
      cur += c;
    }
  }
  if (quoted) throw new GatewayError("EXAMPLE_TEMPLATE_INVALID", "范例模板双引号未闭合");
  flush();
  if (!out.length || out[0] !== "{exe}") throw new GatewayError("EXAMPLE_TEMPLATE_INVALID", "范例模板必须以独立的 {exe} 开头");
  if (out.slice(1).some((x) => x.includes("{exe}"))) throw new GatewayError("EXAMPLE_TEMPLATE_INVALID", "{exe} 只能出现在首位");
  for (const t of out.slice(1)) {
    if ((t.includes("<") || t.includes(">")) && !/^<[^<>\s]+>$/.test(t)) throw new GatewayError("EXAMPLE_UNSUPPORTED", "占位符必须是完整 token");
    if (/^[{$%`]/.test(t) || /[|;&`]/.test(t)) throw new GatewayError("EXAMPLE_UNSUPPORTED", "范例含不支持的 shell 语法");
  }
  return out;
}

export function placeholdersOf(template) {
  const toks = tokenizeTemplate(template);
  const names = new Map();
  for (let i = 1; i < toks.length; i++) {
    const t = toks[i];
    const variadic = /^<([^<>\s]+)\.\.\.>$/.exec(t);
    if (variadic) {
      if (i !== toks.length - 1 || names.has(variadic[1])) throw new GatewayError("EXAMPLE_TEMPLATE_INVALID", "可变占位符只允许最后一个且不得重复");
      names.set(variadic[1], { name: variadic[1], variadic: true });
      continue;
    }
    const scalar = /^<([^<>\s]+)>$/.exec(t);
    if (scalar) {
      if (!names.has(scalar[1])) names.set(scalar[1], { name: scalar[1], variadic: false });
      else if (names.get(scalar[1]).variadic) throw new GatewayError("EXAMPLE_TEMPLATE_INVALID", "占位符用途冲突");
    } else if (t.includes("<") || t.includes(">")) throw new GatewayError("EXAMPLE_TEMPLATE_INVALID", `非法占位符 ${t}`);
  }
  return [...names.values()];
}

export function renderTemplate(template, bindings, { maxArgv = 256, maxArgChars = 32768 } = {}) {
  if (bindings == null || typeof bindings !== "object" || Array.isArray(bindings)) {
    throw new GatewayError("ARGUMENTS_INVALID", "bindings 必须是占位符到字符串/字符串数组的对象");
  }
  const toks = tokenizeTemplate(template);
  const specs = placeholdersOf(template);
  const known = new Set(specs.map((s) => s.name));
  for (const k of Object.keys(bindings)) if (!known.has(k)) throw new GatewayError("ARGUMENTS_EXTRA", `范例没有占位符 <${k}>`);
  for (const s of specs) {
    if (!(s.name in bindings)) throw new GatewayError("ARGUMENTS_MISSING", `缺少占位符 <${s.name}>`);
    const v = bindings[s.name];
    if (s.variadic) {
      if (!Array.isArray(v) || v.length > maxArgv || v.some((x) => typeof x !== "string" || x.length > maxArgChars || x.includes("\0"))) {
        throw new GatewayError("ARGUMENTS_INVALID", `<${s.name}...> 必须是字符串数组（允许空数组）`);
      }
    } else if (typeof v !== "string" || v.length > maxArgChars || v.includes("\0")) {
      throw new GatewayError("ARGUMENTS_INVALID", `<${s.name}> 必须是长度受限的字符串`);
    }
  }
  const out = [];
  for (let i = 1; i < toks.length; i++) {
    const t = toks[i];
    const v = /^<([^<>\s]+)\.\.\.>$/.exec(t);
    if (v) { out.push(...bindings[v[1]]); continue; }
    const scalar = /^<([^<>\s]+)>$/.exec(t);
    out.push(scalar ? bindings[scalar[1]] : t);
  }
  if (out.length > maxArgv) throw new GatewayError("ARGUMENTS_INVALID", `展开后的参数过多（上限 ${maxArgv}）`);
  return out;
}
