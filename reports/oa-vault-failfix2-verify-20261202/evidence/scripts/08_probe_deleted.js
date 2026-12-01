(() => {
  const text = (document.body.innerText || "").replace(/\s+/g, " ");
  const html = document.documentElement.outerHTML;
  const gone = {
    "邀请": /邀请/.test(text),
    "专家中心": /专家中心/.test(text),
    "技能": /技能/.test(text),
    "连接器": /连接器/.test(text),
    "资料库": /资料库/.test(text),
    "全局搜索假overlay": /全局搜索/.test(text)
  };
  const toggles = {
    globalSearchButton: !!document.querySelector('[aria-label*="全局搜索"], [data-testid="global-search"]'),
    rmButton: !!document.querySelector('[data-testid="right-toggle"]')
  };
  return JSON.stringify({ presentTexts: gone, controls: toggles, textLen: text.length, htmlLen: html.length });
})()
