(function () {
  const navList = document.getElementById('navList');
  const content = document.getElementById('content');
  const sidebar = document.getElementById('sidebar');
  // 只有一个分类时不要首页：打开网站直接进入该分类的功能列表
  const SINGLE = MODULES.length === 1 ? MODULES[0] : null;

  // ---------- 导航 ----------
  function buildNav() {
    const items = SINGLE
      ? [{ href: '#/', icon: SINGLE.icon, name: '全部功能', key: '' }]
          .concat(SINGLE.tools.map(t => ({ href: '#/' + SINGLE.id + '/' + t.id, icon: '›', name: t.name, key: t.id })))
      : [{ href: '#/', icon: '🏠', name: '首页', key: '' }]
      .concat(MODULES.map(m => ({ href: '#/' + m.id, icon: m.icon, name: m.name, key: m.id })));
    navList.innerHTML = items.map(i =>
      `<li><a href="${i.href}" data-key="${i.key}"><span class="icon">${i.icon}</span>${i.name}</a></li>`
    ).join('');
  }

  function setActive(key) {
    navList.querySelectorAll('a').forEach(a => {
      a.classList.toggle('active', a.dataset.key === key);
    });
  }

  // ---------- 页面 ----------
  function renderHome() {
    content.innerHTML = `
      <h1>常用功能集合 1</h1>
      <p class="subtitle">个人日常工作与生活常用工具，按模块分类。</p>
      <div class="card-grid">
        ${MODULES.map(m => `
          <a class="card" href="#/${m.id}">
            <div class="card-icon">${m.icon}</div>
            <div class="card-title">${m.name}</div>
            <div class="card-desc">${m.desc}</div>
            <div class="card-meta">${m.tools.length} 个功能</div>
          </a>`).join('')}
      </div>`;
  }

  function renderModule(mod) {
    const body = mod.tools.length
      ? `<div class="card-grid">
          ${mod.tools.map(t => `
            <a class="card" href="#/${mod.id}/${t.id}">
              <div class="card-title">${t.name}</div>
              <div class="card-desc">${t.desc || ''}</div>
            </a>`).join('')}
        </div>`
      : `<div class="placeholder">该模块暂无功能，后续逐步添加。</div>`;
    content.innerHTML = `
      ${SINGLE ? '' : `<div class="breadcrumb"><a href="#/">首页</a> / ${mod.name}</div>`}
      <h1>${mod.icon} ${mod.name}</h1>
      <p class="subtitle">${mod.desc}</p>
      ${body}`;
  }

  function renderTool(mod, tool) {
    content.innerHTML = `
      <div class="breadcrumb">${SINGLE ? '' : '<a href="#/">首页</a> / '}<a href="${SINGLE ? '#/' : '#/' + mod.id}">${mod.name}</a> / ${tool.name}</div>
      <h1>${tool.name}</h1>
      <p class="subtitle">${tool.desc || ''}</p>
      <div class="tool-panel" id="toolPanel"></div>`;
    const panel = document.getElementById('toolPanel');
    if (typeof tool.render === 'function') tool.render(panel);
    else panel.innerHTML = '<div class="placeholder">功能开发中。</div>';
  }

  function renderNotFound() {
    content.innerHTML = `<h1>页面不存在</h1><p><a href="#/">${SINGLE ? '返回功能列表' : '返回首页'}</a></p>`;
  }

  // ---------- 路由 ----------
  function route() {
    const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
    const mod = MODULES.find(m => m.id === parts[0]);
    sidebar.classList.remove('open');

    if (SINGLE && parts.length <= 1 && (!parts[0] || mod)) { setActive(''); renderModule(SINGLE); }
    else if (parts.length === 0) { setActive(''); renderHome(); }
    else if (!mod) { setActive(null); renderNotFound(); }
    else if (parts.length === 1) { setActive(mod.id); renderModule(mod); }
    else {
      setActive(SINGLE ? parts[1] : mod.id);
      const tool = mod.tools.find(t => t.id === parts[1]);
      tool ? renderTool(mod, tool) : renderNotFound();
    }
    window.scrollTo(0, 0);
  }

  document.getElementById('menuToggle').addEventListener('click', () => {
    sidebar.classList.toggle('open');
  });

  buildNav();
  window.addEventListener('hashchange', route);
  route();
})();
