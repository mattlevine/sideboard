/**
 * Finds hard-coded colors in renderer CSS and TS/TSX (used by
 * scripts/check-css-tokens.mjs). Regression fixtures:
 * scripts/fixtures/color-literals/ (checked on every run).
 */

// Every CSS named color (CSS Color 4). `transparent` and `currentColor` are fine.
export const CSS_NAMED_COLORS = `aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue
blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue
darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid
darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink
deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold
goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush
lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey
lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime
limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen
mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin
navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise
palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue
saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow
springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen`
  .split(/\s+/)
  .filter(Boolean);

const NAMES = CSS_NAMED_COLORS.join('|');
const COLOR = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(/g;
// A named color as a whole word, not part of an identifier and not a function (`tan(`).
const NAMED = new RegExp(`(?<![-\\w$.])(?:${NAMES})(?![-\\w(])`, 'gi');
const FONT_PX = /(?<![-\w])font-size:\s*\d+(?:\.\d+)?px/g;
const CONSTANT = /theme-constant:/;

function splitTop(s, sep) {
  const out = [];
  let depth = 0;
  let quote = null;
  let cur = '';
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === sep && depth === 0) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/** Every `prop: value` in a stylesheet, values whole even across lines. */
export function cssDeclarations(css) {
  const src = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  const walk = (text) => {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf('{', i);
      if (open < 0) break;
      let depth = 1;
      let j = open + 1;
      while (j < text.length && depth > 0) {
        if (text[j] === '{') depth++;
        else if (text[j] === '}') depth--;
        j++;
      }
      const body = text.slice(open + 1, j - 1);
      if (body.includes('{')) walk(body);
      else {
        for (const d of splitTop(body, ';')) {
          const k = d.indexOf(':');
          if (k < 0) continue;
          out.push({ prop: d.slice(0, k).trim(), value: d.slice(k + 1).trim() });
        }
      }
      i = j;
    }
  };
  walk(src);
  return out;
}

/** Raw colors (hex, color functions, named) and raw `font-size: Npx` in one stylesheet. */
export function countCssLiterals(css) {
  let colors = 0;
  let fontPx = 0;
  for (const { prop, value } of cssDeclarations(css)) {
    const v = value.replace(/url\((["'])[\s\S]*?\1\)|url\([^)]*\)/g, 'url()').replace(/(["'])[^"']*\1/g, '""');
    colors += (v.match(COLOR) ?? []).length + (v.match(NAMED) ?? []).length;
    fontPx += (`${prop}: ${value}`.match(FONT_PX) ?? []).length;
  }
  return { colors, fontPx };
}

// A color-ish key, then `:` or `=`, then a value that names a color: `color: 'white'`,
// `stroke="black"`, `border: '1px solid red'`, `background-color:white` in a CSS string.
const TS_NAMED = new RegExp(
  `\\b(?:color|colou?r|background(?:Color|-color)?|fill|stroke|border(?:Top|Right|Bottom|Left)?(?:Color|-color)?|outline(?:Color|-color)?|caret(?:Color|-color)|stop(?:Color|-color)|textDecorationColor|text-decoration-color|accentColor|accent-color)` +
    `\\s*[:=]\\s*\\{?\\s*(?:['"\`][^'"\`\\n]*?)?(?<![-\\w$.])(?:${NAMES})(?![-\\w(])`,
  'gi',
);

/** Raw colors in TS/TSX. A `theme-constant:` comment on the line or the line above allows one. */
export function countTsLiterals(source) {
  const lines = source.split('\n');
  let colors = 0;
  lines.forEach((line, i) => {
    if (CONSTANT.test(line) || (i > 0 && CONSTANT.test(lines[i - 1]))) return;
    // Comment-only lines: issue numbers (`#600`) and prose are not colors.
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
    colors += (line.match(COLOR) ?? []).length + (line.match(TS_NAMED) ?? []).length;
  });
  return { colors, fontPx: 0 };
}
