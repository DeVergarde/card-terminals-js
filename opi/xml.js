// SPDX-License-Identifier: ISC

export const namespace = "http://www.nrf-arts.org/IXRetail/namespace";
const xmlNamespace = "http://www.w3.org/XML/1998/namespace";
const xmlnsNamespace = "http://www.w3.org/2000/xmlns/";
const xsi = "http://www.w3.org/2001/XMLSchema-instance";
const name = "[A-Za-z_][A-Za-z0-9_.-]*(?::[A-Za-z_][A-Za-z0-9_.-]*)?";
const tag = new RegExp(name, "y");
const whitespace = /[ \t\r\n]*/y;
const attribute = /[ \t\r\n]*=[ \t\r\n]*(?:"([^"<&]*)"|'([^'<&]*)')/y;
const declaration =
	/^<\?xml[ \t]+version=(?:"1\.0"|'1\.0')(?:[ \t]+encoding=(?:"([A-Za-z0-9_-]+)"|'([A-Za-z0-9_-]+)'))?(?:[ \t]+standalone=(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t]*\?>/;
const invalid = () => new Error("invalid-xml");
const decoder = new TextDecoder("utf-8", { fatal: true });
const maxDepth = 24;
const maxElements = 2048;

export function parseXml(bytes) {
	const xml = decoder.decode(bytes);
	const match = declaration.exec(xml);
	const encoding = (match?.[1] ?? match?.[2] ?? "utf-8").toLowerCase();
	if (encoding !== "utf-8") throw invalid();
	// biome-ignore lint/suspicious/noControlCharactersInRegex: XML forbids these code points.
	if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff&]/u.test(xml))
		throw invalid();
	let at = match?.[0].length ?? 0;
	let elements = 0;

	function take(pattern) {
		pattern.lastIndex = at;
		const token = pattern.exec(xml);
		if (!token) throw invalid();
		at = pattern.lastIndex;
		return token;
	}

	function element(depth, inherited) {
		if (depth > maxDepth || ++elements > maxElements || xml[at++] !== "<")
			throw invalid();
		const qualified = take(tag)[0];
		const attrs = Object.create(null);
		const bindings = new Map(inherited);
		while (true) {
			const space = take(whitespace)[0];
			if (xml[at] === ">" || xml.startsWith("/>", at)) break;
			if (!space) throw invalid();
			const key = take(tag)[0];
			const value = take(attribute);
			if (Object.hasOwn(attrs, key)) throw invalid();
			attrs[key] = value[1] ?? value[2];
			if (key === "xmlns" || key.startsWith("xmlns:")) {
				const prefix = key === "xmlns" ? "" : key.slice(6);
				if (
					prefix === "xml" ||
					prefix === "xmlns" ||
					attrs[key] === xmlNamespace ||
					attrs[key] === xmlnsNamespace ||
					(prefix && !attrs[key])
				)
					throw invalid();
				bindings.set(prefix, attrs[key]);
			}
		}
		const parts = qualified.split(":");
		const uri = bindings.get(parts.length === 2 ? parts[0] : "");
		if (uri !== namespace && (uri || parts.length === 2)) throw invalid();
		const schemaAttributes = new Set();
		for (const key of Object.keys(attrs)) {
			if (!key.includes(":") || key.startsWith("xmlns:")) continue;
			const [prefix, local] = key.split(":");
			if (
				bindings.get(prefix) !== xsi ||
				!["schemaLocation", "noNamespaceSchemaLocation"].includes(local) ||
				schemaAttributes.has(local)
			)
				throw invalid();
			schemaAttributes.add(local);
		}

		const node = { name: parts.at(-1), attrs, children: [], text: "" };
		if (xml.startsWith("/>", at)) {
			at += 2;
			return node;
		}
		at++;
		while (!xml.startsWith("</", at)) {
			if (xml[at] === "<") {
				node.children.push(element(depth + 1, bindings));
			} else {
				const next = xml.indexOf("<", at);
				if (next < 0) throw invalid();
				const value = xml.slice(at, next);
				if (value.includes("]]>")) throw invalid();
				node.text += value;
				at = next;
			}
		}
		at += 2;
		if (take(tag)[0] !== qualified) throw invalid();
		take(whitespace);
		if (xml[at++] !== ">") throw invalid();
		return node;
	}

	take(whitespace);
	const root = element(1, new Map());
	take(whitespace);
	if (at !== xml.length) throw invalid();
	return root;
}

export function child(node, name) {
	const matches = node.children.filter((entry) => entry.name === name);
	if (matches.length > 1) throw invalid();
	return matches[0];
}
