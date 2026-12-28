import { type DriverPatch, marker } from "./format.js";

/**
 * Role queries that skip the elements that cannot match, for getByRole() and role= selectors in
 * patchright-core's injected script. Two checks run before the work they save, and each skips only
 * an element that cannot match:
 *
 * - by tag: an element without a role attribute has its tag's implicit role, none, or the
 *   presentation role it inherits, so for any other role only the tags that can give it are asked
 *   for their role (IMPLICIT_ROLES_BY_TAG is kImplicitRoleByTagName of the pinned version, and a
 *   test holds the two together);
 * - by name: before the accessible name of an element is computed, the characters it is made of
 *   are collected along the same steps, with the same helpers, and an element whose characters
 *   cannot hold the name asked for is skipped. Anything the walk does not follow (labels,
 *   aria-labelledby, aria-owns, shadow trees, slots, titles, form controls, other tags) leaves the
 *   element to the full computation, and so does a page where the walk tells nothing for most
 *   elements.
 *
 * What saves the time is the CSS content of the ::before and ::after pseudo-elements, which a name
 * asks for on every element it visits and which takes a computed style each. In the utility world,
 * where page scripts cannot change what style sheets look like, the walk reads the style sheets of
 * the element's document or shadow root once per query, and looks up the pseudo-elements only of
 * the elements that a rule giving content can match (by the id, class or tag its selector ends
 * with). A rule it cannot follow (a cross-origin style sheet, nested rules, a selector without an
 * id, class or tag, content on an element itself, an animation of content) makes it look up every
 * element, as without the patch. So does every element that can host a shadow tree, and every
 * child of one: a closed shadow tree's style sheets cannot be read, and its :host and ::slotted()
 * rules reach those elements. A style sheet that a browser extension adds on its own (not as a
 * style element in the page) is in no list the page has: an extension that gives an element
 * pseudo-element content that way can make a query with that content in its name miss the
 * element, which is why this setting is off by default.
 *
 * The approach comes from Flashwright's roleSelectorEngine.ts, roleUtils.ts and pseudoContent.ts
 * (commit af826c536d4b4cb6447242da65164506e9d1acfd), written again for this version of the script.
 */

const ID = "role-prefilter";

/** The roles each tag can give an element without a role attribute (patchright-core 1.66.1). */
export const IMPLICIT_ROLES_BY_TAG: Readonly<Record<string, readonly string[]>> = {
  A: ["link"],
  AREA: ["link"],
  ARTICLE: ["article"],
  ASIDE: ["complementary"],
  BLOCKQUOTE: ["blockquote"],
  BUTTON: ["button"],
  CAPTION: ["caption"],
  CODE: ["code"],
  DATALIST: ["listbox"],
  DD: ["definition"],
  DEL: ["deletion"],
  DETAILS: ["group"],
  DFN: ["term"],
  DIALOG: ["dialog"],
  DT: ["term"],
  EM: ["emphasis"],
  FIELDSET: ["group"],
  FIGURE: ["figure"],
  FOOTER: ["contentinfo"],
  FORM: ["form"],
  H1: ["heading"],
  H2: ["heading"],
  H3: ["heading"],
  H4: ["heading"],
  H5: ["heading"],
  H6: ["heading"],
  HEADER: ["banner"],
  HR: ["separator"],
  HTML: ["document"],
  IMG: ["presentation", "img"],
  INPUT: ["combobox", "searchbox", "textbox", "button", "checkbox", "spinbutton", "radio", "slider"],
  INS: ["insertion"],
  LI: ["listitem"],
  MAIN: ["main"],
  MARK: ["mark"],
  MATH: ["math"],
  MENU: ["list"],
  METER: ["meter"],
  NAV: ["navigation"],
  OL: ["list"],
  OPTGROUP: ["group"],
  OPTION: ["option"],
  OUTPUT: ["status"],
  P: ["paragraph"],
  PROGRESS: ["progressbar"],
  SEARCH: ["search"],
  SECTION: ["region"],
  SELECT: ["listbox", "combobox"],
  STRONG: ["strong"],
  SUB: ["subscript"],
  SUP: ["superscript"],
  SVG: ["img"],
  TABLE: ["table"],
  TBODY: ["rowgroup"],
  TD: ["gridcell", "cell"],
  TEXTAREA: ["textbox"],
  TFOOT: ["rowgroup"],
  TH: ["columnheader", "rowheader"],
  THEAD: ["rowgroup"],
  TIME: ["time"],
  TR: ["row"],
  UL: ["list"],
};

/**
 * The tags a descendant may have and still be followed: without a role attribute, each one's
 * implicit role (or none, or an inherited presentation role) lets a name take its content in
 * descendants (allowsNameFromContent), none is a form control, and none is named another way.
 */
const CONTENT_TAGS = [
  "A",
  "ABBR",
  "B",
  "BDI",
  "BDO",
  "BR",
  "BUTTON",
  "CITE",
  "CODE",
  "DATA",
  "DD",
  "DEL",
  "DFN",
  "DIV",
  "DL",
  "DT",
  "EM",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "I",
  "INS",
  "KBD",
  "LABEL",
  "LI",
  "MARK",
  "OL",
  "P",
  "PRE",
  "S",
  "SAMP",
  "SMALL",
  "SPAN",
  "STRONG",
  "SUB",
  "SUP",
  "TBODY",
  "TD",
  "TFOOT",
  "TH",
  "THEAD",
  "TIME",
  "TR",
  "U",
  "UL",
  "VAR",
  "WBR",
];

/** The HTML elements that attachShadow() accepts, besides custom elements (the DOM standard's list). */
const SHADOW_HOST_TAGS = [
  "article",
  "aside",
  "blockquote",
  "body",
  "div",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "main",
  "nav",
  "p",
  "section",
  "span",
];

/** The tags whose own name the walk follows, from their content. */
const TARGET_TAGS = ["A", "BUTTON", "H1", "H2", "H3", "H4", "H5", "H6", "TD", "TH", "TR"];

/** allowsNameFromContent()'s roles that always take a name from content. */
const FROM_CONTENT_ROLES = [
  "button",
  "cell",
  "checkbox",
  "columnheader",
  "gridcell",
  "heading",
  "link",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "row",
  "rowheader",
  "switch",
  "tab",
  "tooltip",
  "treeitem",
];

/** CSS rules that give no element any content and hold no rules that could. */
const INERT_RULES = [
  "CSSFontFaceRule",
  "CSSNamespaceRule",
  "CSSPageRule",
  "CSSMarginRule",
  "CSSCounterStyleRule",
  "CSSPropertyRule",
  "CSSLayerStatementRule",
  "CSSFontFeatureValuesRule",
  "CSSFontPaletteValuesRule",
  "CSSViewTransitionRule",
  "CSSPositionTryRule",
];

/**
 * The helpers, added to the injected script just before queryRole(). They run in the page, as the
 * rest of the injected script, and use its own helpers (elementSafeTagName, getAriaRole,
 * getCSSContent, isElementHiddenForAria, isElementIgnoredForAria, trimFlatString, globalOptions).
 */
export const HELPERS = String.raw`${marker(ID)}
var turnoTagsByRole;
function turnoTagsWithRole(role) {
  if (role === "presentation" || role === "none")
    return void 0;
  if (!turnoTagsByRole) {
    turnoTagsByRole = new Map();
    const table = ${JSON.stringify(IMPLICIT_ROLES_BY_TAG)};
    for (const tag of Object.keys(table)) {
      for (const r of table[tag]) {
        let tags = turnoTagsByRole.get(r);
        if (!tags)
          turnoTagsByRole.set(r, tags = new Set());
        tags.add(tag);
      }
    }
  }
  return turnoTagsByRole.get(role) || new Set();
}
function turnoStrip(text) {
  return text.replace(/[\s\u200b\u00ad]+/g, "");
}
function turnoRegexLiteral(source) {
  let literal = "";
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === "\\") {
      const next = source[++i];
      if (next === void 0 || /[0-9A-Za-z]/.test(next))
        return void 0;
      literal += next;
    } else if ("^$.*+?()[]{}|/".includes(c)) {
      return void 0;
    } else {
      literal += c;
    }
  }
  return literal;
}
function turnoCanonicalize(text) {
  let result = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const upper = c.toUpperCase();
    result += upper.length !== 1 || (c.charCodeAt(0) >= 128 && upper.charCodeAt(0) < 128) ? c : upper;
  }
  return result;
}
function turnoNameNeedle(name, caseSensitive) {
  let literal;
  let fold = turnoStrip;
  if (typeof name === "string") {
    literal = name;
    if (!caseSensitive)
      fold = (text) => turnoStrip(text).toUpperCase();
  } else if (name instanceof RegExp && caseSensitive && /^[ims]*$/.test(name.flags)) {
    literal = turnoRegexLiteral(name.source);
    if (name.flags.includes("i"))
      fold = (text) => turnoCanonicalize(turnoStrip(text));
  }
  if (literal === void 0 || /[\ud800-\udfff]/.test(literal))
    return void 0;
  const characters = fold(literal);
  return characters ? { characters, fold } : void 0;
}
function turnoSplitSelectors(text) {
  const out = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") {
      i++;
    } else if (quote) {
      if (c === quote)
        quote = "";
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === "(" || c === "[") {
      depth++;
    } else if (c === ")" || c === "]") {
      depth--;
    } else if (c === "," && !depth) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
}
function turnoParseSelector(text) {
  const parts = [];
  const n = text.length;
  let i = 0;
  const ident = () => {
    let value = "";
    while (i < n) {
      const c = text[i];
      if (c === "\\") {
        const hex = /^[0-9a-fA-F]{1,6}/.exec(text.slice(i + 1, i + 7));
        if (hex) {
          const code = parseInt(hex[0], 16);
          value += code === 0 || code > 1114111 || (code >= 55296 && code <= 57343) ? "\ufffd" : String.fromCodePoint(code);
          i += 1 + hex[0].length;
          if (text[i] === "\r" && text[i + 1] === "\n")
            i += 2;
          else if (/[ \t\n\r\f]/.test(text[i] || ""))
            i++;
        } else if (i + 1 < n) {
          value += text[i + 1];
          i += 2;
        } else {
          return "";
        }
      } else if (/[A-Za-z0-9_-]/.test(c) || c.charCodeAt(0) >= 128) {
        value += c;
        i++;
      } else {
        break;
      }
    }
    return value;
  };
  const balanced = () => {
    let depth = 0;
    let quote = "";
    for (; i < n; i++) {
      const c = text[i];
      if (c === "\\") {
        i++;
      } else if (quote) {
        if (c === quote)
          quote = "";
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === "(" || c === "[") {
        depth++;
      } else if (c === ")" || c === "]") {
        if (!--depth) {
          i++;
          return true;
        }
      }
    }
    return false;
  };
  while (i < n) {
    const c = text[i];
    if (" \t\n\r\f>+~".includes(c)) {
      parts.push({ kind: "combinator" });
      i++;
    } else if (c === "#" || c === ".") {
      i++;
      const name = ident();
      if (!name)
        return void 0;
      parts.push({ kind: c === "#" ? "id" : "class", name });
    } else if (c === "[") {
      if (!balanced())
        return void 0;
      parts.push({ kind: "attribute" });
    } else if (c === ":") {
      i++;
      let element = text[i] === ":";
      if (element)
        i++;
      const name = ident().toLowerCase();
      if (!name)
        return void 0;
      if (text[i] === "(" && !balanced())
        return void 0;
      if (["before", "after", "first-line", "first-letter"].includes(name))
        element = true;
      parts.push({ kind: element ? "pseudo-element" : "pseudo-class", name });
    } else if (c === "*") {
      i++;
      if (text[i] === "|")
        return void 0;
      parts.push({ kind: "universal" });
    } else {
      const name = ident();
      if (!name || text[i] === "|")
        return void 0;
      parts.push({ kind: "tag", name: name.toLowerCase() });
    }
  }
  return parts;
}
function turnoContentKey(selector) {
  const parts = turnoParseSelector(selector);
  if (!parts)
    return void 0;
  let last = -1;
  for (let k = 0; k < parts.length; k++) {
    if (parts[k].kind === "pseudo-element")
      last = k;
  }
  if (last < 0)
    return { own: true };
  if (parts[last].name !== "before" && parts[last].name !== "after")
    return { ignore: true };
  let id;
  let cls;
  let tag;
  for (let k = last - 1; k >= 0 && parts[k].kind !== "combinator"; k--) {
    const part = parts[k];
    if (part.kind === "pseudo-element" || (part.kind === "pseudo-class" && part.name.startsWith("host")))
      return void 0;
    if (part.kind === "id")
      id = part.name;
    else if (part.kind === "class")
      cls = part.name;
    else if (part.kind === "tag")
      tag = part.name;
  }
  if (id !== void 0)
    return { kind: "ids", name: id };
  if (cls !== void 0)
    return { kind: "classes", name: cls };
  if (tag !== void 0)
    return { kind: "tags", name: tag };
  return void 0;
}
function turnoIsA(value, names) {
  for (const name of names) {
    const type = globalThis[name];
    if (typeof type === "function" && value instanceof type)
      return true;
  }
  return false;
}
function turnoAddRules(rules, matcher, depth, nested) {
  if (depth > 32)
    return false;
  for (const rule of rules) {
    if (turnoIsA(rule, ["CSSStyleRule"])) {
      const content = rule.style.getPropertyValue("content").trim();
      if (content && content !== "none" && content !== "normal") {
        if (nested)
          return false;
        const empty = content === '""' || content === "''";
        for (const selector of turnoSplitSelectors(rule.selectorText)) {
          const key = turnoContentKey(selector.trim());
          if (!key || key.own)
            return false;
          if (key.ignore || empty)
            continue;
          matcher[key.kind].add(matcher.quirks && key.kind !== "tags" ? key.name.toLowerCase() : key.name);
        }
      }
      if (rule.cssRules && rule.cssRules.length && !turnoAddRules(rule.cssRules, matcher, depth + 1, true))
        return false;
    } else if (turnoIsA(rule, ["CSSImportRule"])) {
      if (rule.styleSheet && !turnoAddSheet(rule.styleSheet, matcher, depth + 1))
        return false;
    } else if (turnoIsA(rule, ["CSSKeyframesRule"])) {
      for (const frame of rule.cssRules) {
        if (!frame.style || frame.style.getPropertyValue("content"))
          return false;
      }
    } else if (turnoIsA(rule, ["CSSGroupingRule"])) {
      if (!turnoAddRules(rule.cssRules, matcher, depth + 1, nested))
        return false;
    } else if (!turnoIsA(rule, ${JSON.stringify(INERT_RULES)})) {
      return false;
    }
  }
  return true;
}
function turnoAddSheet(sheet, matcher, depth) {
  let rules;
  try {
    rules = sheet.cssRules;
  } catch (e) {
    return false;
  }
  return !!rules && turnoAddRules(rules, matcher, depth, false);
}
function turnoBuildMatcher(root) {
  const document = root.nodeType === 9 ? root : root.ownerDocument;
  const matcher = { ids: new Set(), classes: new Set(), tags: new Set(), quirks: !document || document.compatMode === "BackCompat" };
  if (typeof root.getAnimations !== "function")
    return null;
  for (const animation of root.getAnimations()) {
    const effect = animation.effect;
    if (!effect || typeof effect.getKeyframes !== "function")
      return null;
    for (const keyframe of effect.getKeyframes()) {
      if ("content" in keyframe)
        return null;
    }
  }
  for (const sheet of [...root.styleSheets, ...(root.adoptedStyleSheets || [])]) {
    if (!turnoAddSheet(sheet, matcher, 0))
      return null;
  }
  return matcher;
}
var turnoMatchers = new Map();
var turnoShadowHostTags = new Set(${JSON.stringify(SHADOW_HOST_TAGS)});
function turnoMayHostShadow(element) {
  return element.namespaceURI === "http://www.w3.org/1999/xhtml" && (element.localName.includes("-") || element.hasAttribute("is") || turnoShadowHostTags.has(element.localName));
}
function turnoMayHaveContent(element) {
  if (!globalOptions.turnoUtilityWorld || globalOptions.browserNameForWorkarounds !== "chromium")
    return true;
  if (elementSafeTagName(element) === "Q" || element.hasAttribute("part") || element.hasAttribute("exportparts"))
    return true;
  if (element.hasAttribute("style") && (!element.style || element.style.getPropertyValue("content")))
    return true;
  // A closed shadow tree's style sheets are out of reach, and its :host and ::slotted() rules
  // give content to its host and to the host's children: those take the full lookup.
  if (turnoMayHostShadow(element) || (element.parentElement && turnoMayHostShadow(element.parentElement)))
    return true;
  const root = element.getRootNode();
  if (root.nodeType !== 9 && !(root.nodeType === 11 && root.host))
    return true;
  let matcher = turnoMatchers.get(root);
  if (matcher === void 0) {
    try {
      matcher = turnoBuildMatcher(root);
    } catch (e) {
      matcher = null;
    }
    turnoMatchers.set(root, matcher);
  }
  if (!matcher)
    return true;
  const fold = (value) => matcher.quirks ? value.toLowerCase() : value;
  if (element.id && matcher.ids.has(fold(element.id)))
    return true;
  for (const name of element.classList) {
    if (matcher.classes.has(fold(name)))
      return true;
  }
  return matcher.tags.has(element.localName.toLowerCase());
}
var turnoContentTags = new Set(${JSON.stringify(CONTENT_TAGS)});
var turnoTargetTags = new Set(${JSON.stringify(TARGET_TAGS)});
var turnoFromContentRoles = new Set(${JSON.stringify(FROM_CONTENT_ROLES)});
function turnoNamedOtherwise(element) {
  return element.hasAttribute("role") || element.hasAttribute("aria-labelledby") || element.hasAttribute("aria-owns") || !!(element.ariaLabelledByElements && element.ariaLabelledByElements.length) || !!element.shadowRoot || !!element.assignedSlot;
}
function turnoNameCharacters(target, includeHidden) {
  const html = "http://www.w3.org/1999/xhtml";
  const svg = "http://www.w3.org/2000/svg";
  const targetTag = elementSafeTagName(target);
  if (!turnoTargetTags.has(targetTag) || target.namespaceURI !== html || !turnoFromContentRoles.has(getAriaRole(target) || ""))
    return void 0;
  if (turnoNamedOtherwise(target) || target.hasAttribute("title"))
    return void 0;
  const targetLabel = target.getAttribute("aria-label") || "";
  if (trimFlatString(targetLabel))
    return targetLabel;
  if (targetTag === "BUTTON" && target.labels && target.labels.length)
    return void 0;
  let characters = "";
  const content = (element) => {
    const styled = turnoMayHaveContent(element);
    if (styled)
      characters += getCSSContent(element, "::before") || "";
    const own = styled ? getCSSContent(element) : void 0;
    if (own !== void 0) {
      characters += own;
    } else {
      for (let child = element.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 3)
          characters += child.textContent || "";
        else if (child.nodeType === 1 && !descendant(child))
          return false;
      }
    }
    if (styled)
      characters += getCSSContent(element, "::after") || "";
    return true;
  };
  const descendant = (element) => {
    if (turnoNamedOtherwise(element) || element.hasAttribute("contenteditable"))
      return false;
    if (!includeHidden && (isElementIgnoredForAria(element) || isElementHiddenForAria(element)))
      return true;
    const tag = elementSafeTagName(element);
    // aria-label only once the tag is known not to be a form control: inside a name, a control
    // gives its value, and the full computation reads that before aria-label.
    const label = element.getAttribute("aria-label") || "";
    if (tag === "SVG" && element.namespaceURI === svg) {
      if (trimFlatString(label)) {
        characters += label;
        return true;
      }
      for (let child = element.firstElementChild; child; child = child.nextElementSibling) {
        if (elementSafeTagName(child) === "TITLE")
          return false;
      }
      const title = element.getAttribute("title") || "";
      if (trimFlatString(title))
        characters += title;
      return true;
    }
    if (element.namespaceURI !== html || tag.includes("-"))
      return false;
    if (tag === "IMG") {
      if (trimFlatString(label)) {
        characters += label;
        return true;
      }
      const role = getAriaRole(element) || "";
      if (role === "presentation" || role === "none")
        return content(element);
      const alt = element.getAttribute("alt") || "";
      characters += trimFlatString(alt) ? alt : element.getAttribute("title") || "";
      return true;
    }
    if (!turnoContentTags.has(tag))
      return false;
    if (trimFlatString(label)) {
      characters += label;
      return true;
    }
    if (element.hasAttribute("title") || (tag === "BUTTON" && element.labels && element.labels.length))
      return false;
    return content(element);
  };
  if (!content(target) || /[\ud800-\udfff]/.test(characters))
    return void 0;
  return characters;
}
`;

/** Code as it stands inside the single-quoted string that holds the injected script. */
function inInjectedSource(code: string): string {
  return code.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n");
}

const QUERY_ROLE_HEAD = `function queryRole(scope, options, internal) {
  const result = [];
  const match = (element) => {
    if (getAriaRole(element) !== options.role)
      return;`;

const BEFORE_HIDDEN = `    if (options.disabled !== void 0 && getAriaDisabled(element) !== options.disabled)
      return;
    if (!options.includeHidden) {
      const isHidden = isElementHiddenForAria(element);`;

const TRAVERSAL = `    for (const element of root.querySelectorAll("*")) {
      match(element);`;

const GLOBAL_OPTIONS = "    setGlobalOptions({ browserNameForWorkarounds: options.browserName });";

export const ROLE_PREFILTER: DriverPatch = {
  id: ID,
  setting: "--role-prefilter",
  reason:
    "Role queries with a name compute the accessible name of every element of the role; this skips the elements whose names cannot match before that work.",
  edits: [
    {
      anchor: inInjectedSource(QUERY_ROLE_HEAD),
      replacement: inInjectedSource(
        `${HELPERS}${QUERY_ROLE_HEAD.replace(
          "  const result = [];\n",
          `  const result = [];
  ${marker(ID)}
  turnoMatchers = new Map();
  const turnoTags = turnoTagsWithRole(options.role);
  const turnoNeedle = options.name === void 0 ? void 0 : turnoNameNeedle(options.name, !!options.nameExact);
  let turnoAsked = 0;
  let turnoUnknown = 0;
`,
        )}`,
      ),
    },
    {
      anchor: inInjectedSource(BEFORE_HIDDEN),
      replacement: inInjectedSource(
        BEFORE_HIDDEN.replace(
          "    if (!options.includeHidden) {",
          `    ${marker(ID)}
    if (turnoNeedle && (turnoAsked < 16 || turnoUnknown * 2 < turnoAsked)) {
      const characters = turnoNameCharacters(element, !!options.includeHidden);
      ++turnoAsked;
      if (characters === void 0)
        ++turnoUnknown;
      else if (!turnoNeedle.fold(characters).includes(turnoNeedle.characters))
        return;
    }
    if (!options.includeHidden) {`,
        ),
      ),
    },
    {
      anchor: inInjectedSource(TRAVERSAL),
      replacement: inInjectedSource(
        TRAVERSAL.replace(
          "      match(element);",
          `      ${marker(ID)}
      if (!turnoTags || turnoTags.has(elementSafeTagName(element)) || element.hasAttribute("role"))
        match(element);`,
        ),
      ),
    },
    {
      anchor: inInjectedSource(GLOBAL_OPTIONS),
      replacement: inInjectedSource(
        `    ${marker(ID)}
    setGlobalOptions({ browserNameForWorkarounds: options.browserName, turnoUtilityWorld: !!options.isUtilityWorld });`,
      ),
    },
  ],
};
