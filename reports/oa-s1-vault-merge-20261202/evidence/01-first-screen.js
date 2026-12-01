(() => {
  const root = document.querySelector('[data-testid="wave3-app"]');
  const boot = document.getElementById('boot');
  const text = document.body.innerText;
  return JSON.stringify({
    bootGone: !boot,
    appRoot: !!root,
    appChildren: document.getElementById('app')?.children.length ?? -1,
    title: document.title,
    textLen: text.length,
    firstScreen: {
      hasComposer: !!document.querySelector('[data-testid="composer"]') || !!document.querySelector('textarea'),
      hasModelPanel: !!document.querySelector('[data-testid="model-panel"], [data-testid="generation-panel"]'),
      sample: text.slice(0, 220)
    },
    viewport: { w: innerWidth, h: innerHeight },
    bodyOverflowX: document.body.scrollWidth > innerWidth
  }, null, 1);
})()
