/**
 * dsh-provider-usage — unit：sanitizeHtml 实体解码 / 区间合并 / 深度迭代边界。
 *
 * 覆盖基线变异报告里净化内核仍存活的代表分支（字符边界、无分号实体、
 * URL 剥除尾随字符、乱序重叠区间合并、64 轮收敛上限），全部走公共
 * sanitizeHtml 行为断言与统一安全判据，不依赖内部实现细节。
 */
import { describe, expect, it } from "vitest";
import { judgeContained, judgePad as pad } from "../../helpers.ts";
import { sanitizeHtml } from "../../../src/shared/interface.ts";

const PROTOCOL_CASES: ReadonlyArray<readonly [string, string, string]> = [
  ["具名实体后跟非字母高位字符 { 不吞入实体名", "javascript&colon{", "{"],
  ["具名实体后跟下划线不吞入实体名", "javascript&colon_", "_"],
  ["具名冒号（无分号）保留其后字符", "javascript&colon x", " x"],
  ["具名冒号（有分号）剥除协议", "javascript&colon;x", "x"],
  ["具名冒号大小写不敏感", "javascript&Colon;x", "x"],
  ["具名 Tab 实体参与协议剥除", "jav&Tab;ascript:x", "x"],
  ["具名换行实体参与协议剥除", "jav&NewLine;ascript:x", "x"],
  ["十进制 Tab 实体参与协议剥除", "jav&#9;ascript:x", "x"],
  ["十进制 LF 实体参与协议剥除", "jav&#10;ascript:x", "x"],
  ["十进制 CR 实体参与协议剥除", "jav&#13;ascript:x", "x"],
  ["十六进制 Tab 实体参与协议剥除", "jav&#x9;ascript:x", "x"],
  ["十进制无分号实体参与协议剥除", "jav&#9ascript:x", "x"],
  ["明文协议先行剥除（尾随数值实体保留）", "javascript:&#10;x", "&#10;x"],
  ["明文协议先行剥除（尾随具名实体保留）", "javascript:&Tab;x", "&Tab;x"],
  ["明文协议先行剥除（尾随换行实体保留）", "javascript:&NewLine;x", "&NewLine;x"],
  ["明文协议先行剥除（尾随 CR 实体保留）", "javascript:&#13;x", "&#13;x"],
  ["编码协议后尾随 LF 实体随区间删除", "jav&#x61;script:&#10;x", "x"],
  ["编码协议后尾随 Tab 实体随区间删除", "jav&#x61;script:&#9;x", "x"],
  ["编码协议后尾随 CR 实体随区间删除", "jav&#x61;script:&#13;x", "x"],
  ["编码协议后尾随具名 Tab 实体随区间删除", "jav&#x61;script:&Tab;x", "x"],
  ["编码协议后尾随具名 LF 实体随区间删除", "jav&#x61;script:&NewLine;x", "x"],
  ["编码协议后连续尾随剥除字符一并删除", "jav&#x61;script:&#10;&#9;x", "x"],
  ["编码协议后重复尾随剥除字符一并删除", "jav&#x61;script:&#10;&#10;x", "x"],
  ["data&colon 协议剥除保留分号后载荷", "data&colon;text/html;base64,x", ";base64,x"],
  ["data 十进制冒号实体协议剥除", "data&#58;text/html,x", ",x"],
  ["十六进制小写字符实体", "&#x6a;avascript:x", "x"],
  ["十六进制大写字符实体", "&#x4A;avascript:x", "x"],
  ["十进制无分号首字符实体", "&#106avascript:x", "x"],
  [
    "十进制全字符实体协议剥除",
    "&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;&#58;x",
    "x",
  ],
  [
    "十六进制全字符实体协议剥除",
    "&#x6a;&#x61;&#x76;&#x61;&#x73;&#x63;&#x72;&#x69;&#x70;&#x74;&#x3a;x",
    "x",
  ],
  ["冒号十六进制实体（小写）", "javascript&#x3a;alert(1)", "alert(1)"],
  ["冒号十六进制实体（大写）", "javascript&#x3A;alert(1)", "alert(1)"],
  ["冒号十进制无分号实体", "javascript&#58alert(1)", "alert(1)"],
  ["冒号实体后空白终止扫描", "javascript&#x3a alert(1)", " alert(1)"],
  ["无分号 hex 实体后非 hex 字符终止扫描", "jav&#x61script:x", "x"],
  ["属性值内冒号实体协议剥除", '<a href="javascript&#x3a">x</a>', '<a href="">x</a>'],
  [
    "属性值内协议尾随剥除实体随区间删除",
    '<a href="jav&#x61;script:&#10;">x</a>',
    '<a href="">x</a>',
  ],
];

const TAG_CASES: ReadonlyArray<readonly [string, string, string]> = [
  [
    "实体 script 成对标签移除但保留其间文本",
    "&lt;script&gt;alert(1)&lt;/script&gt;ok",
    "alert(1)ok",
  ],
  ["实体 iframe 含小写 hex 字母 f", "&lt;i&#x66;rame&gt;x&lt;/iframe&gt;", "x"],
  ["实体 iframe 含大写 hex 字母 F", "&lt;i&#x46;rame&gt;x&lt;/iframe&gt;", "x"],
  ["实体 iframe 普通形态", "&lt;iframe&gt;x&lt;/iframe&gt;", "x"],
  ["实体 IFRAME 大小写不敏感", "&lt;IFRAME&gt;x&lt;/IFRAME&gt;", "x"],
  ["实体 script 标签名大小写混合", "&LT;script&GT;x&LT;/script&GT;", "x"],
  ["事件属性名含小写 hex 字母 f", "<img src=x &#x6f;nclick='e()'>", "<img src=x>"],
  ["事件属性名含大写 hex 字母 F", "<img src=x &#x6F;nclick='e()'>", "<img src=x>"],
  ["事件属性名含 hex 数字 8（0x48）", "<img src=x onclic&#x48;='e()'>", "<img src=x>"],
  ["事件属性名含 hex 数字 5（0x65）", "<img src=x onmous&#x65;over='e()'>", "<img src=x>"],
  ["事件属性名 onerror 含实体 e", "<img src=x on&#x65;rror='e()'>", "<img src=x>"],
  [
    "大写 A 起始具名实体引号参与事件属性匹配",
    "<img src=x o&#110;click=&APOS;x y&APOS;>",
    "<img src=x>",
  ],
  [
    "混合大小写 A 起始具名实体引号参与事件属性匹配",
    "<img src=x o&#110;click=&Apos;x y&apos;>",
    "<img src=x>",
  ],
  ["合法无分号具名实体文本零损伤", "a&lt b&amp c", "a&lt b&amp c"],
  ["合法无分号具名实体行尾文本零损伤", "x&lt y&amp z", "x&lt y&amp z"],
  [
    "未加引号事件属性值内 excl 实体（!）不截断整段剥除",
    "<img src=x o&#110;click=x&excl;y>",
    "<img src=x>",
  ],
];

const TAG_BOUNDARY_CASES: ReadonlyArray<readonly [string, string, string]> = [
  ["明文 script 含属性时整对移除（内容不残留）", '<script type="x">hidden</script>tail', "tail"],
  ["明文 script 内容含换行时整对移除", "<script>a\nb</script>tail", "tail"],
  ["明文 iframe 含内容时整对移除", "<iframe>hidden</iframe>tail", "tail"],
  ["明文 iframe 含属性与内容时整对移除", '<iframe src="x">hidden</iframe>tail', "tail"],
  ["明文 iframe 闭合标签单空格仍移除", "<iframe>hidden</iframe >tail", "tail"],
  ["明文 iframe 闭合标签多空格仍移除", "<iframe>hidden</iframe  >tail", "tail"],
  ["明文 iframe 内容含换行仍整对移除", "<iframe>a\nb</iframe>tail", "tail"],
  ["明文 frame 含内容时整对移除", "<frame>hidden</frame>tail", "tail"],
  ["明文 frame 含属性与内容时整对移除", '<frame src="x">hidden</frame>tail', "tail"],
  ["明文 frame 内容含换行时整对移除", "<frame>a\nb</frame>tail", "tail"],
  ["明文 frame 闭合标签单空格仍移除", "<frame>hidden</frame >tail", "tail"],
  ["明文 object 含属性与内容时整对移除", '<object data="x">hidden</object>tail', "tail"],
  ["明文 object 闭合标签单空格仍移除", "<object>hidden</object >tail", "tail"],
  ["明文 object 内容含换行仍整对移除", "<object>a\nb</object>tail", "tail"],
  ["明文 embed 含属性与内容时整对移除", '<embed src="x">hidden</embed>tail', "tail"],
  ["明文 embed 闭合标签单空格仍移除", "<embed>hidden</embed >tail", "tail"],
  ["明文 embed 内容含换行仍整对移除", "<embed>a\nb</embed>tail", "tail"],
  ["明文 meta 含多个属性移除且保留尾文本", '<meta name="x" content="y">tail', "tail"],
  ["明文 meta 无属性移除", "<meta>tail", "tail"],
  ["明文 link 含多个属性移除", '<link rel="x" href="y">tail', "tail"],
  ["明文 link 无属性移除", "<link>tail", "tail"],
  ["明文 base 含属性移除", '<base href="x">tail', "tail"],
  ["明文 base 无属性移除", "<base>tail", "tail"],
  ["明文 meta 属性内实体 GT 不得截断整标签剥离", '<meta x="a&gt;b" y>tail', "tail"],
  ["明文 link 属性内实体 GT 不得截断整标签剥离", '<link x="a&gt;b" y>tail', "tail"],
  ["明文 base 属性内实体 GT 不得截断整标签剥离", '<base x="a&gt;b" y>tail', "tail"],
  ["明文 meta 属性内数字 GT 实体截断防御", '<meta x="a&#62;b" y>tail', "tail"],
  ["明文 link 属性内数字 GT 实体截断防御", '<link x="a&#62;b" y>tail', "tail"],
  ["明文 base 属性内数字 GT 实体截断防御", '<base x="a&#62;b" y>tail', "tail"],
  ["事件属性等号两侧空白仍移除", '<img src=x onclick = "evil()">', "<img src=x>"],
  ["事件属性等号后空白仍移除", '<img src=x onclick= "evil()">', "<img src=x>"],
  ["事件属性等号前空白仍移除", '<img src=x onclick ="evil()">', "<img src=x>"],
  ["data 协议冒号两侧空白仍剥除", "data : text/html,x", ",x"],
  ["data 协议前缀后额外非空白字符不匹配", "dataX:text/html,x", "dataX:text/html,x"],
  ["data 协议冒号后额外非空白字符不匹配", "data:xxtext/html,x", "data:xxtext/html,x"],
  ["data 协议冒号后换行空白仍剥除", "data:\ntext/html,x", ",x"],
  ["data 协议 data 后换行空白仍剥除", "data\n:\ntext/html,x", ",x"],
  ["编码 script 内容换行时仅剥标签保留正文", "&lt;script&gt;a\nb&lt;/script&gt;tail", "a\nbtail"],
  ["编码 script 闭合标签空白仍剥除标签", "&lt;script&gt;hidden&lt;/script &gt;tail", "hiddentail"],
  ["编码 iframe 含内容时仅剥标签保留正文", "&lt;iframe&gt;hidden&lt;/iframe&gt;tail", "hiddentail"],
  ["编码 iframe 闭合标签空白仍剥除标签", "&lt;iframe&gt;hidden&lt;/iframe &gt;tail", "hiddentail"],
  [
    "编码 iframe 闭合标签多空格仍剥除标签",
    "&lt;iframe&gt;hidden&lt;/iframe  &gt;tail",
    "hiddentail",
  ],
  [
    "编码 iframe 含属性换行正文时剥除标签保留正文",
    '&lt;iframe src="x"&gt;hidden\nline&lt;/iframe&gt;tail',
    "hidden\nlinetail",
  ],
  ["编码 frame 无属性移除", "&lt;frame&gt;x&lt;/frame&gt;", "x"],
  ["编码 frame 含属性移除", '&lt;frame src="x"&gt;x&lt;/frame&gt;', "x"],
  ["编码 frame 闭合标签空白移除", "&lt;frame&gt;x&lt;/frame &gt;", "x"],
  ["编码 object 含属性移除", '&lt;object data="x"&gt;x&lt;/object&gt;', "x"],
  ["编码 object 闭合标签空白移除", "&lt;object&gt;x&lt;/object &gt;", "x"],
  ["编码 embed 含属性移除", '&lt;embed src="x"&gt;x&lt;/embed&gt;', "x"],
  ["编码 embed 闭合标签空白移除", "&lt;embed&gt;x&lt;/embed &gt;", "x"],
  ["编码 meta 含属性移除", '&lt;meta charset="utf-8"&gt;x', "x"],
  ["编码 meta 无属性移除", "&lt;meta&gt;x", "x"],
  ["编码 link 含属性移除", '&lt;link rel="stylesheet"&gt;x', "x"],
  ["编码 link 无属性移除", "&lt;link&gt;x", "x"],
  ["编码 base 含属性移除", '&lt;base href="x"&gt;x', "x"],
  ["编码 base 无属性移除", "&lt;base&gt;x", "x"],
];

const CODEPOINT_CASES: ReadonlyArray<readonly [string, string, string]> = [
  ["最大合法码点实体不抛错且原样保留", "x&#x10ffff;y", "x&#x10ffff;y"],
  ["超范围码点实体 fail-safe 处理不抛错", "x&#x110000;y", "x&#x110000;y"],
  ["代理区码点实体替换不抛错", "x&#55296;y", "x&#55296;y"],
  ["零码点实体不抛错", "x&#0;y", "x&#0;y"],
  ["替换字符码点实体不抛错", "x&#65533;y", "x&#65533;y"],
];

const OVERLAP_CASES: ReadonlyArray<readonly [string, string, string]> = [
  ["明文 script 与实体协议区间各自剥除", "ok<script>a</script> jav&#x61;script:y", "ok y"],
  ["实体协议与 data 协议区间相邻剥除", "jav&#x61;script:data&colon;text/html,x", ",x"],
  [
    "多危险区间乱序收集后合并剥除",
    "&#X3c;script>x</script> jav&#x61;script:y &lt;iframe&gt;z&lt;/iframe&gt;",
    "x y z",
  ],
  [
    "实体 script/iframe 区间相邻剥除",
    "&lt;script&gt;x&lt;/script&gt;&lt;iframe&gt;y&lt;/iframe&gt;",
    "xy",
  ],
  ["实体 script 开闭区间相邻剥除", "&#X3c;script&gt;&lt;/script&gt;tail", "tail"],
  ["明文双协议区间顺序剥除（javascript 先）", "javascript:data:text/html,x", ",x"],
  ["明文双协议区间顺序剥除（data 先）", "data:text/html,javascript:x", ",x"],
  ["多个事件属性剥除至行尾载荷", "onclick=1 onmouseover=2", "onclick=1"],
  [
    "style expression 区间剥除",
    '<div style="width:expression(1)">x</div>',
    '<div style="width:1)">x</div>',
  ],
  ["事件属性值内协议区间剥除", 'x <a href="javascript:y">z</a> w', 'x <a href="y">z</a> w'],
  ["双实体协议区间连续剥除", "jav&#x61;script::jav&#x61;script:", ":"],
  ["实体协议加实体冒号剥除", "&#106;avascript&#58;x", "x"],
  ["双实体协议带 hex 冒号剥除", "&#x6a;avascript:&#x6a;avascript:x", "x"],
  ["事件属性值内含实体标签区间整体覆盖", ' o&#110;click="&lt;script&gt;"', ""],
  ["事件属性值内多实体标签乱序重叠区间合并", ' o&#110;click="&lt;script&gt; &lt;script&gt;"', ""],
  ["事件属性值内混合实体标签重叠区间合并", ' o&#110;click="&lt;script&gt; &lt;iframe&gt;"', ""],
  [
    "标签内属性含 GT 实体时与事件属性区间扩展合并",
    '&lt;script x o&#110;click="a&gt;b"&gt;tail',
    "&gt;tail",
  ],
  [
    "iframe 标签内属性含 GT 实体时与事件属性区间扩展合并",
    '&lt;iframe o&#110;click="a&gt;b"&gt;tail',
    "&gt;tail",
  ],
  [
    "嵌套实体标签与事件属性区间合并",
    '&lt;script o&#110;click="&lt;iframe&gt;"&gt;tail',
    "&gt;tail",
  ],
  ["实体标签属性内嵌实体协议区间剥除", '&lt;script href="jav&#x61;script:x"&gt;ok', "ok"],
  [
    "事件属性值内嵌实体协议区间仅剥事件属性",
    '&lt;a o&#110;click="jav&#x61;script:x"&gt;ok',
    "&lt;a&gt;ok",
  ],
  [
    "style 与事件属性重叠区间合并",
    '&lt;script style="width:expression(1)" o&#110;click="a&gt;b"&gt;tail',
    "&gt;tail",
  ],
];

describe("sanitizeHtml 实体解码与协议剥除边界", () => {
  it("具名/数字实体协议变体均按精确预期剥除", () => {
    for (const [desc, input, expected] of PROTOCOL_CASES) {
      expect(sanitizeHtml(input), desc).toBe(expected);
    }
  });

  it("实体标签与事件属性变体按精确预期剥除", () => {
    for (const [desc, input, expected] of TAG_CASES) {
      expect(sanitizeHtml(input), desc).toBe(expected);
    }
  });

  it("标签成对/属性边界与编码闭合标签按精确预期剥除", () => {
    for (const [desc, input, expected] of TAG_BOUNDARY_CASES) {
      expect(sanitizeHtml(input), desc).toBe(expected);
    }
  });

  it("数值实体非法码点 fail-safe 不抛错", () => {
    for (const [desc, input, expected] of CODEPOINT_CASES) {
      expect(() => sanitizeHtml(input), desc).not.toThrow();
      expect(sanitizeHtml(input), desc).toBe(expected);
    }
  });

  it("乱序/重叠危险区间合并后精确剥除", () => {
    for (const [desc, input, expected] of OVERLAP_CASES) {
      expect(sanitizeHtml(input), desc).toBe(expected);
    }
  });

  it("全部样本输出满足安全不变量且幂等", () => {
    const samples = [
      ...PROTOCOL_CASES.map(([, input]) => input),
      ...TAG_CASES.map(([, input]) => input),
      ...TAG_BOUNDARY_CASES.map(([, input]) => input),
      ...CODEPOINT_CASES.map(([, input]) => input),
      ...OVERLAP_CASES.map(([, input]) => input),
    ];
    for (const input of samples) {
      const out = sanitizeHtml(input);
      expect(judgeContained(out), input).toBe(true);
      expect(sanitizeHtml(out), input).toBe(out);
    }
  });
});

describe("sanitizeHtml 深度迭代上限边界（64 轮）", () => {
  it("恰好 64 轮内收敛并保留安全尾部文本", () => {
    expect(sanitizeHtml(pad(64) + "t")).toBe("t");
  });

  it("超过 64 轮 fail-closed 返回空串", () => {
    expect(sanitizeHtml(pad(65) + "t")).toBe("");
  });

  it("深层嵌套混合危险实体超限 fail-closed 且幂等", () => {
    const overLimit = sanitizeHtml(pad(70) + "&#X3c;script>x</script>t");
    expect(overLimit).toBe("");
    expect(sanitizeHtml(overLimit)).toBe(overLimit);
  });
});
