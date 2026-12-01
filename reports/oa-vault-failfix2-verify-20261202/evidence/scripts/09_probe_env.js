(() => {
  const root = document.querySelector('[data-testid="wave3-app"]');
  return JSON.stringify({
    appAlive: !!root,
    url: location.href,
    title: document.title,
    bodyText: (document.body.innerText || "").replace(/\s+/g, " ").slice(0, 300)
  });
})()
