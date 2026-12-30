// 简单路由系统

// 路由映射表
const routes = {
    'playground': 'playground', // GAP-011: 静态 Playground 页面
    'models': 'models',
    'tokens': 'tokens',
    'logs': 'logs',
    'midjourney': 'midjourney', // GAP-004 part 3: static Midjourney task page
    'balance': 'balance',
    'subscription': 'subscription', // P0-2: /api/subscription/* 用户端入口
    'aff': 'aff',
    'settings': 'settings',
    'security': 'security',
};

// 初始化路由
function initRouter() {
    // 处理初始路由
    handleRouteChange();
    
    // 监听 hash 变化
    window.addEventListener('hashchange', handleRouteChange);
}

// 处理路由变化
function handleRouteChange() {
    let route = window.location.hash.slice(1); // 移除 # 符号
    
    // 处理 /tab 格式
    if (route.startsWith('/')) {
        route = route.slice(1);
    }
    
    // 如果路由无效，默认跳转到 models
    if (!routes[route]) {
        route = 'models';
    }
    
    // 切换标签页
    switchTab(route);
}

// 导航到指定路由
function navigateTo(tabId) {
    window.location.hash = `#/${tabId}`;
}
