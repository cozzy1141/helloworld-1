// API 调用函数集

// 全局用户 ID
let currentUserId = localStorage.getItem('userId');
// 全局显示除数：使用后端配额换算（QUOTA_PER_DOLLAR）并同时除以2（项目展示约定）
const DISPLAY_DIVISOR = (typeof QUOTA_PER_DOLLAR === 'number' ? QUOTA_PER_DOLLAR : 500000) * 2;

// 发送邮箱验证码
async function sendEmailVerification(email) {
    try {
        const res = await fetch(`/api/verification?email=${encodeURIComponent(email)}`, {
            method: 'GET',
            credentials: 'include'
        });
        const json = await res.json();
        return json;
    } catch (e) {
        console.error('发送验证码失败:', e);
        return { success: false, message: '网络错误，请稍后重试' };
    }
}

// 带认证的 fetch 请求
function fetchWithAuth(url, options = {}) {
    if (currentUserId) {
        options.headers = options.headers || {};
        options.headers['New-Api-User'] = currentUserId;
    }
    options.credentials = 'include';
    return fetch(url, options);
}

// 获取当前用户信息
async function loadUserSelf() {
    try {
        const res = await fetchWithAuth('/api/user/self');
        
        // 处理会话失效
        if (res.status === 401 || res.status === 403) {
            localStorage.removeItem('userId');
            window.location.href = 'login.html';
            return;
        }

        const json = await res.json();
        if (json.success && json.data) {
            const user = json.data;
            
            // 更新通用信息
            const usernameEl = document.getElementById('display-username');
            if (usernameEl) usernameEl.textContent = user.username;
            
            const balanceStr = `$${(user.quota / 500000).toFixed(2)}`;
            const quotaEl = document.getElementById('display-quota');
            if (quotaEl) quotaEl.textContent = balanceStr;
            
            const bigDisplay = document.getElementById('balance-big-display');
            if (bigDisplay) bigDisplay.textContent = balanceStr;

            // 更新邀请管理页面信息
            const affQuotaEl = document.getElementById('aff-quota-display');
            if (affQuotaEl) affQuotaEl.textContent = `$${(user.aff_quota / 500000).toFixed(2)}`;
            
            const affHistoryEl = document.getElementById('aff-history-display');
            if (affHistoryEl) affHistoryEl.textContent = `$${(user.aff_history_quota / 500000).toFixed(2)}`;
            
            const affCountEl = document.getElementById('aff-count-display');
            if (affCountEl) affCountEl.textContent = user.aff_count || 0;
            
            const affCodeEl = document.getElementById('aff-code-display');
            if (affCodeEl) affCodeEl.textContent = user.aff_code || '--';

            const affLinkInput = document.getElementById('aff-link-input');
            if (affLinkInput && user.aff_code) {
                const cleanPath = window.location.pathname.replace(/\/+$/, '');
                const lastSlash = cleanPath.lastIndexOf('/');
                const baseDir = lastSlash >= 0 ? cleanPath.slice(0, lastSlash + 1) : '/';
                const baseUrl = `${window.location.origin}${baseDir}register`;
                affLinkInput.value = `${baseUrl}?aff=${user.aff_code}`;
            }
        }
    } catch (e) {
        console.error(e);
    }
}

// 登出
function logout() {
    fetchWithAuth('/api/user/logout', { method: 'GET' }).finally(() => {
        localStorage.removeItem('userId');
        window.location.href = 'login.html';
    });
}

// 加载模型列表
async function loadModels() {
    const container = document.getElementById('model-list-container');
    container.innerHTML = `<div class="empty-state">${t('正在加载模型列表...')}</div>`;
    try {
        // 并行请求 models 与 pricing
        const [modelsRes, pricingRes] = await Promise.all([
            fetchWithAuth('/api/user/models'),
            fetchWithAuth('/api/pricing')
        ]);

        const modelsJson = await modelsRes.json().catch(() => ({}));
        const pricingJson = await pricingRes.json().catch(() => ({}));

        const models = (modelsJson && Array.isArray(modelsJson.data)) ? modelsJson.data : [];
        const pricingData = (pricingJson && Array.isArray(pricingJson.data)) ? pricingJson.data : [];
        const groupRatio = (pricingJson && typeof pricingJson.group_ratio === 'number') ? pricingJson.group_ratio : 1.0;
        const perCallLabel = (typeof getCurrentLanguage === 'function' && getCurrentLanguage() === 'en') ? 'call' : '次';
        const inputLabel = (typeof getCurrentLanguage === 'function' && getCurrentLanguage() === 'en') ? 'Input' : '输入';
        const outputLabel = (typeof getCurrentLanguage === 'function' && getCurrentLanguage() === 'en') ? 'Output' : '输出';

        if (!models || models.length === 0) {
            container.innerHTML = `<div class="empty-state">${t('暂无可用模型')}</div>`;
            return;
        }

        // 构建 pricing 映射表（按 model_name）
        const pricingMap = {};
        pricingData.forEach(p => {
            if (p && p.model_name) pricingMap[p.model_name] = p;
        });

        // 按供应商分组
        const groups = {};
        models.forEach(model => {
            const name = (typeof model === 'string') ? model : (model.model_name || model.id || model);
            const provider = getProvider(name);
            if (!groups[provider]) groups[provider] = [];
            groups[provider].push({ raw: model, name });
        });

        // 渲染分组与 pricing 卡片（优先使用 /api/pricing 返回的数据）
        // 默认仅展示 USD（token -> USD 换算），不提供切换
        let html = '';
        // 构建 vendor 映射（如果存在）
        const vendorMap = {};
        if (pricingJson && Array.isArray(pricingJson.vendors)) {
            pricingJson.vendors.forEach(v => {
                if (v && typeof v.id !== 'undefined') vendorMap[v.id] = v;
            });
        }

        // 如果 pricingData 存在且非空，则以 pricingData 为主，渲染卡片风格（可展示更多信息）
        if (pricingData && pricingData.length > 0) {
            // 按供应商分组 pricingData
            const pricedGroups = {};
            pricingData.forEach(p => {
                // 优先使用 pricing 返回的供应商信息进行归类：vendor_id -> vendors 映射，或直接使用 p.vendor_name / p.provider 字段
                const vendorName = (p && typeof p.vendor_id !== 'undefined' && vendorMap[p.vendor_id]) ? vendorMap[p.vendor_id].name : (p.vendor_name || p.provider || p.vendor || t('其他模型'));
                if (!pricedGroups[vendorName]) pricedGroups[vendorName] = [];
                pricedGroups[vendorName].push(p);
            });

            const priorityOrder = ['OpenAI', 'Anthropic', 'Google', 'DeepSeek', 'Zhipu', 'MiniMax', 'xAI', 'Meta', 'Mistral AI', 'Baidu', 'Alibaba', 'Tencent', 'Midjourney'];
            const sortedProviders = Object.keys(pricedGroups).sort((a, b) => {
                const idxA = priorityOrder.indexOf(a);
                const idxB = priorityOrder.indexOf(b);
                if (idxA !== -1 && idxB !== -1) return idxA - idxB;
                if (idxA !== -1) return -1;
                if (idxB !== -1) return 1;
                return a.localeCompare(b);
            });

            sortedProviders.forEach(provider => {
                html += `
                    <div class="provider-group">
                        <div class="provider-title">${provider}</div>
                        <div class="model-grid">
                            ${pricedGroups[provider].map(p => {
                                const mName = p.model_name || p.id || '-';
                                const vendorName = (p && typeof p.vendor_id !== 'undefined' && vendorMap[p.vendor_id]) ? vendorMap[p.vendor_id].name : '';
                                const description = p.description || '';
                                const tags = Array.isArray(p.tags) ? p.tags : [];

                                let priceBlock = '';
                                const usedGroupRatio = typeof pricingJson.group_ratio === 'number' ? pricingJson.group_ratio : 1.0;

                                if (p.quota_type === 1 && typeof p.model_price === 'number') {
                                    const fixed = p.model_price * usedGroupRatio;
                                    // 按次计费，明确标注单位为「次」
                                    priceBlock = `<div class="price-fixed">${formatPrice(fixed)} / ${perCallLabel}</div>`;
                                } else if (p.quota_type === 0) {
                                    const inputUnit = p.model_ratio || 0;
                                    const outputUnit = p.completion_ratio || 0;
                                    // 按文档公式：inputUSD = model_ratio * 2 * usedGroupRatio
                                    // completionUSD = model_ratio * completion_ratio * 2 * usedGroupRatio
                                    // 显示为 /M，则再乘以 1000000
                                    const inputUSD = inputUnit * 2 * usedGroupRatio;
                                    const outputUSD = inputUnit * outputUnit * 2 * usedGroupRatio;
                                    // 默认 USD 展示：使用全局 DISPLAY_DIVISOR 进行换算
                                    const inputPerM = (inputUSD * 1000000) / DISPLAY_DIVISOR;
                                    const outputPerM = (outputUSD * 1000000) / DISPLAY_DIVISOR;
                                    priceBlock = `
                                        <div class="price-token">
                                            <div class="price-row"><span class="price-icon">🔸</span><span class="price-val">${formatPrice(inputPerM)}</span><span class="price-unit"> /M ${inputLabel}</span></div>
                                            <div class="price-row"><span class="price-icon">🔹</span><span class="price-val">${formatPrice(outputPerM)}</span><span class="price-unit"> /M ${outputLabel}</span></div>
                                        </div>
                                    `;
                                }

                                const tagsHtml = tags.length ? `<div class="tags">${tags.map(t => `<span class="tag">${t}</span>`).join('')}</div>` : '';                                const descHtml = description ? `<div class="model-desc">${escapeHtml(description)}</div>` : '';

                                const modelIdToCopy = p.model_name || p.id || '';
                                const modelIdToCopyEsc = modelIdToCopy.replace(/'/g, "\\'");

                                return `
                                    <div class="model-card">
                                        <div class="card-body">
                                            <div class="card-title">
                                                <div class="model-name">${mName}</div>
                                                <button class="btn-copy" title="${t('复制')}" data-action="copy-model" data-model="${modelIdToCopyEsc}" aria-label="${t('复制')}">
                                                    <svg class="copy-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                                                        <rect x="8" y="8" width="13" height="13" rx="2" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
                                                        <path d="M16 8V5C16 3.89543 15.1046 3 14 3H5C3.89543 3 3 3.89543 3 5V14C3 15.1046 3.89543 16 5 16H8" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
                                                    </svg>
                                                </button>
                                            </div>
                                            ${descHtml}
                                            ${tagsHtml}

                                            <div class="card-sep" aria-hidden="true"></div>

                                            <div class="billing ${p.quota_type === 0 ? 'billing-token' : 'billing-fixed'}">
                                                ${p.quota_type === 0 ? `
                                                    ${(() => {
                                                        const baseInput = (p.model_ratio||0) * 2 * usedGroupRatio * 1000000;
                                                        const baseOutput = (p.model_ratio||0) * (p.completion_ratio||0) * 2 * usedGroupRatio * 1000000;
                                                        const divisor = DISPLAY_DIVISOR;
                                                        return `<div class="billing-left"><span class="price-val">${formatPrice(baseInput / divisor)}</span><span class="price-unit"> /M ${inputLabel}</span></div><div class="billing-right"><span class="price-val">${formatPrice(baseOutput / divisor)}</span><span class="price-unit"> /M ${outputLabel}</span></div>`;
                                                    })()}
                                                ` : `<div class="billing-right"><span class="price-val">${formatPrice((p.model_price||0)*usedGroupRatio)}</span><span class="price-unit"> / ${perCallLabel}</span></div>`}
                                            </div>

                                        </div>
                                    </div>
                                `;
                            }).join('')}
                        </div>
                    </div>
                `;
            });

            container.innerHTML = html;
            return;
        }

        // 否则回退到原先基于 models 列表的轻量显示
        const sortedProviders = Object.keys(groups).sort((a, b) => {
            const priorityOrder = ['OpenAI', 'Anthropic', 'Google', 'DeepSeek', 'Zhipu', 'MiniMax', 'xAI', 'Meta', 'Mistral AI', 'Baidu', 'Alibaba', 'Tencent', 'Midjourney'];
            const idxA = priorityOrder.indexOf(a);
            const idxB = priorityOrder.indexOf(b);
            if (idxA !== -1 && idxB !== -1) return idxA - idxB;
            if (idxA !== -1) return -1;
            if (idxB !== -1) return 1;
            return a.localeCompare(b);
        });

        sortedProviders.forEach(provider => {
            html += `
                <div class="provider-group">
                    <div class="provider-title">${provider}</div>
                    <div class="model-grid">
                        ${groups[provider].map(item => {
                            const mName = item.name;
                            const modelIdToCopy = (typeof item.raw === 'string') ? item.raw : (item.raw.id || item.raw.model_name || item.name);
                            const modelIdToCopyEsc = String(modelIdToCopy).replace(/'/g, "\\'");
                            return `
                                <div class="model-chip">
                                    <div class="chip-row">
                                        <span class="model-name">${mName}</span>
                                        <button class="btn-copy" title="${t('复制')}" data-action="copy-model" data-model="${modelIdToCopyEsc}" aria-label="${t('复制')}">
                                            <svg class="copy-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                                                <rect x="8" y="8" width="13" height="13" rx="2" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
                                                <path d="M16 8V5C16 3.89543 15.1046 3 14 3H5C3.89543 3 3 3.89543 3 5V14C3 15.1046 3.89543 16 5 16H8" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
                                            </svg>
                                        </button>
                                    </div>
                                    ${pricingMap[mName] ? `<div class="chip-sep" aria-hidden="true"></div><div class="chip-price">${pricingMap[mName].quota_type === 1 ? `${formatPrice(pricingMap[mName].model_price * (pricingJson.group_ratio||1.0))} / ${perCallLabel}` : `${formatPrice(((((pricingMap[mName].model_ratio||0)*2*(pricingJson.group_ratio||1.0))*1000) / DISPLAY_DIVISOR))} / 1k tokens`}</div>` : ''} 
                                </div>
                            `;
                        }).join('')}
                    </div>
                </div>
            `;
        });

        container.innerHTML = html;
    } catch (e) {
        console.error(e);
        container.innerHTML = `<div class="empty-state">${t('加载模型失败')}</div>`;
    }
}

// 显示模型定价详情（轻量）
async function showPricingDetail(modelName) {
    try {
        const res = await fetchWithAuth('/api/pricing');
        const json = await res.json();
        if (!(json && Array.isArray(json.data))) {
            showToast('无法获取定价信息', 'error');
            return;
        }
        const item = json.data.find(p => p.model_name === modelName || p.id === modelName);
        if (!item) {
            showToast('未找到定价详情', 'info');
            return;
        }

        const vendor = (json.vendors && Array.isArray(json.vendors)) ? (json.vendors.find(v => v.id === item.vendor_id) || {}) : {};
        const isEn = (typeof getCurrentLanguage === 'function' && getCurrentLanguage() === 'en');
        const perCallLabel = isEn ? 'call' : '次';
        const inputLabel = isEn ? 'Input' : '输入';
        const outputLabel = isEn ? 'Output' : '输出';
        const vendorLabel = isEn ? 'Vendor' : '供应商';
        const descLabel = isEn ? 'Description' : '描述';
        const tagLabel = isEn ? 'Tags' : '标签';
        let message = `${item.model_name}\n`;
        if (item.quota_type === 1) message += `${isEn ? 'Fixed price' : '固定价格'}: ${formatPrice(item.model_price * (json.group_ratio || 1.0))} / ${perCallLabel}`;
        else if (item.quota_type === 0) {
            const groupRatioUsed = (json.group_ratio || 1.0);
            const inputUSD = (item.model_ratio || 0) * 2 * groupRatioUsed;
            const outputUSD = (item.model_ratio || 0) * (item.completion_ratio || 0) * 2 * groupRatioUsed;
            const inputPerM = (inputUSD * 1000000) / DISPLAY_DIVISOR;
            const outputPerM = (outputUSD * 1000000) / DISPLAY_DIVISOR;
            message += `${inputLabel}: ${formatPrice(inputPerM)} /M (USD)\n${outputLabel}: ${formatPrice(outputPerM)} /M (USD)`;
        }
        if (vendor && vendor.name) message += `\n${vendorLabel}: ${vendor.name}`;
        if (item.description) message += `\n${descLabel}: ${item.description}`;
        if (Array.isArray(item.tags) && item.tags.length) message += `\n${tagLabel}: ${item.tags.join(', ')}`;

        showToast(message, 'info', 6000);
    } catch (e) {
        console.error(e);
        showToast('获取定价详情失败', 'error');
    }
}

// 加载当前用户可选令牌分组（用于新建令牌下拉框）
async function loadTokenGroupOptions() {
    const select = document.getElementById('token-group');
    if (!select) return;
    const previous = select.value;
    const followLabel = typeof t === 'function' ? t('跟随账号分组（默认）') : '跟随账号分组（默认）';
    try {
        const res = await fetchWithAuth('/api/user/groups');
        const json = await res.json().catch(() => null);
        const data = (json && json.success && json.data) ? json.data : {};
        select.innerHTML = '';
        const follow = document.createElement('option');
        follow.value = '';
        follow.textContent = followLabel;
        select.appendChild(follow);
        Object.keys(data).sort().forEach((name) => {
            const opt = document.createElement('option');
            opt.value = name;
            const ratio = Number(data[name] && data[name].ratio);
            opt.textContent = Number.isFinite(ratio) ? `${name} (x${ratio})` : name;
            select.appendChild(opt);
        });
        if ([...select.options].some((o) => o.value === previous)) select.value = previous;
    } catch (e) {
        console.error('加载令牌分组失败:', e);
    }
}

// 加载令牌列表
async function loadTokens() {
    const tbody = document.getElementById('token-list-body');
    const loader = document.getElementById('token-loading');
    tbody.innerHTML = '';
    loader.style.display = 'block';

    try {
        const res = await fetchWithAuth('/api/token/?page=1&page_size=50');
        if (res.status === 401 || res.status === 403) {
            localStorage.removeItem('userId');
            window.location.href = 'login.html';
            return;
        }
        const json = await res.json().catch(() => null);

        if (!json || !json.success || !json.data || !Array.isArray(json.data.items)) {
            tbody.innerHTML = `<tr><td colspan="7" class="table-empty-cell">${t('加载失败')}</td></tr>`;
            if (json && json.message) {
                showToast(json.message, 'error');
            }
            return;
        }

        if (json.data.items.length === 0) {
            tbody.innerHTML = `<tr><td colspan="7" class="table-empty-cell">${t('没有令牌')}</td></tr>`;
            return;
        }

        tbody.innerHTML = json.data.items.map(token => {
            const tokenName = typeof token.name === 'string' ? token.name : '--';
            const tokenNameAttr = tokenName.replace(/"/g, '&quot;');
            const rawKey = typeof token.key === 'string' ? token.key : '';
            const fullKey = rawKey ? (rawKey.startsWith('sk-') ? rawKey : `sk-${rawKey}`) : '';
            const keyPreview = fullKey ? `${fullKey.slice(0, 8)}***` : '--';
            const keyCell = fullKey ? `
                        <div class="token-key-cell" data-action="copy-key" data-key="${fullKey}" title="${t('点击复制')}">
                            <span class="token-key">${keyPreview}</span>
                            <svg class="copy-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                                <rect x="8" y="8" width="13" height="13" rx="2" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
                                <path d="M16 8V5C16 3.89543 15.1046 3 14 3H5C3.89543 3 3 3.89543 3 5V14C3 15.1046 3.89543 16 5 16H8" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
                            </svg>
                        </div>
                    ` : `<span class="token-key">--</span>`;

            return `
                <tr>
                    <td>${escapeHtml(tokenName)}</td>
                    <td>
                        ${keyCell}
                    </td>
                    <td>${renderStatus(token.status)}</td>
                    <td>${token.group ? escapeHtml(token.group) : escapeHtml(t('跟随账号'))}</td>
                    <td>${(token.used_quota / 500000).toFixed(4)}</td>
                    <td>${token.unlimited_quota ? t('无限制') : (token.remain_quota / 500000).toFixed(4)}</td>
                    <td>
                        <button class="btn-text danger" data-action="delete-token" data-token-id="${token.id}" data-token-name="${tokenNameAttr}">${t('删除')}</button>
                    </td>
                </tr>
            `;
        }).join('');
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="7" class="table-empty-cell">${t('加载失败')}</td></tr>`;
    } finally {
        loader.style.display = 'none';
    }
}

// 删除令牌
async function deleteToken(id) {
    try {
        const res = await fetchWithAuth(`/api/token/${id}`, { method: 'DELETE' });
        const json = await res.json();
        if (!json.success) {
            showToast(json.message || '删除令牌失败', 'error');
            return false;
        }
        return true;
    } catch (e) {
        console.error('删除令牌错误:', e);
        showToast('删除令牌失败：' + e.message, 'error');
        return false;
    }
}

// 加载使用日志
async function loadLogs(forceReload = false) {
    const tbody = document.getElementById('log-list-body');
    const loader = document.getElementById('log-loading');
    const pagination = document.getElementById('log-pagination');
    
    // 如果已有数据且不强制重新加载，直接渲染当前页
    if (allLogs.length > 0 && !forceReload) {
        renderLogPage();
        return;
    }

    // 清空当前视图
    tbody.innerHTML = '';
    loader.style.display = 'block';
    pagination.classList.add('is-hidden');

    try {
        // 一次性获取所有日志（使用较大的page_size）
        const res = await fetchWithAuth('/api/log/self?page=1&page_size=5000');
        const json = await res.json();
        loader.style.display = 'none';

        if (json.success && json.data) {
            const logs = json.data.items || [];
            const apiTotal = json.data.total || logs.length;
            // console.log('一次性加载所有日志:', { 
            //     请求数量: logs.length, 
            //     API返回总数: apiTotal,
            //     是否有更多数据: apiTotal > logs.length,
            //     原始数据: json.data
            // });

            if (logs.length === 0) {
                tbody.innerHTML = `<tr><td colspan="6" class="table-empty-cell">${t('无日志记录')}</td></tr>`;
                allLogs = [];
                return;
            }

            // 过滤有效日志并存储
            allLogs = logs.filter(l => l && l.created_at && (l.model_name || l.content));
            logTotalPages = Math.ceil(allLogs.length / PAGE_SIZE) || 1;
            
            // console.log('有效日志数量:', allLogs.length, '总页数:', logTotalPages);
            
            // 渲染第一页
            renderLogPage();
        } else {
            tbody.innerHTML = `<tr><td colspan="6" class="table-empty-cell">${t('加载失败')}</td></tr>`;
            allLogs = [];
        }
    } catch (e) {
        console.error(e);
        loader.style.display = 'none';
        tbody.innerHTML = `<tr><td colspan="6" class="table-empty-cell">${t('加载失败')}</td></tr>`;
        allLogs = [];
    }
}

// 导出本人日志为 NDJSON（上游 /api/log/self/export）。逐块读取响应体，
// 这样 2 万行上限的导出也不会在浏览器里堆成一个大字符串；服务端返回
// 非 2xx（401/403/429/范围超限）时是 JSON 错误包，解析后提示。
async function exportLogs() {
    try {
        const res = await fetchWithAuth('/api/log/self/export');
        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        if (!res.ok || !contentType.includes('ndjson')) {
            let message = '日志导出失败';
            try {
                const err = await res.json();
                message = err.message || err.error || message;
            } catch (e) { /* non-JSON error page */ }
            showToast(message, 'error');
            return;
        }
        const chunks = [];
        if (res.body && typeof res.body.getReader === 'function') {
            const reader = res.body.getReader();
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                chunks.push(value);
            }
        } else {
            chunks.push(new TextEncoder().encode(await res.text()));
        }
        const blob = new Blob(chunks, { type: 'application/x-ndjson' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
        link.href = url;
        link.download = `logs-self-${stamp}.ndjson`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showToast(t('日志导出已开始'), 'success');
    } catch (e) {
        console.error('导出日志失败:', e);
        showToast('日志导出失败：' + e.message, 'error');
    }
}

// 渲染日志页面
function renderLogPage() {
    const tbody = document.getElementById('log-list-body');
    const pagination = document.getElementById('log-pagination');
    
    if (allLogs.length === 0) {
        tbody.innerHTML = `<tr><td colspan="6" class="table-empty-cell">${t('无日志记录')}</td></tr>`;
        pagination.classList.add('is-hidden');
        return;
    }
    
    // 计算当前页的数据范围
    const startIndex = (currentLogPage - 1) * PAGE_SIZE;
    const endIndex = Math.min(startIndex + PAGE_SIZE, allLogs.length);
    const pageData = allLogs.slice(startIndex, endIndex);
    
    // console.log('渲染页面:', { currentLogPage, startIndex, endIndex, pageData: pageData.length });
    
    // 渲染当前页数据
    tbody.innerHTML = pageData.map(l => `
        <tr>
            <td>${formatDate(l.created_at)}</td>
            <td>${l.model_name || l.content || '-'}</td>
            <td>${l.token_name || '-'}</td>
            <td>${l.prompt_tokens || 0}</td>
            <td>${l.completion_tokens || 0}</td>
            <td>${(l.quota / 500000).toFixed(6)} $</td>
        </tr>
    `).join('');
    
    // 更新分页控件
    if (logTotalPages > 1) {
        pagination.classList.remove('is-hidden');
        document.getElementById('log-page-info').textContent = (typeof getCurrentLanguage === 'function' && getCurrentLanguage() === 'en')
            ? `Page ${currentLogPage} / ${logTotalPages}`
            : `第 ${currentLogPage} / ${logTotalPages} 页`;
        document.getElementById('log-prev-btn').disabled = (currentLogPage <= 1);
        document.getElementById('log-next-btn').disabled = (currentLogPage >= logTotalPages);
    } else {
        pagination.classList.add('is-hidden');
    }
}

// 复制模型名称到剪贴板
function copyModelName(modelName) {
    navigator.clipboard.writeText(modelName).then(() => {
        // 显示复制成功提示
        showToast('已复制: ' + modelName, 'success');
    }).catch(err => {
        console.error('复制失败:', err);
        // 降级方案：使用传统方法
        const textarea = document.createElement('textarea');
        textarea.value = modelName;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        try {
            document.execCommand('copy');
            showToast('已复制: ' + modelName, 'success');
        } catch (e) {
            console.error('复制失败:', e);
            showToast('复制失败，请重试', 'error');
        }
        document.body.removeChild(textarea);
    });
}

// 创建新的令牌
async function createToken(tokenData) {
    try {
        const res = await fetchWithAuth('/api/token/', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(tokenData)
        });

        const json = await res.json();

        if (!json.success) {
            showToast(json.message || '创建令牌失败', 'error');
            return false;
        }

        return true;
    } catch (e) {
        console.error('创建令牌错误:', e);
        showToast('创建令牌失败：' + e.message, 'error');
        return false;
    }
}

// ===== 充值功能相关 =====

// 获取充值配置信息
async function getTopupInfo() {
    try {
        console.log('[TopUp] 获取充值配置');
        const res = await fetchWithAuth('/api/user/topup/info');
        const json = await res.json();
        console.log('[TopUp] 充值配置响应:', json);
        if (json.success && json.data) {
            return json.data;
        }
        return null;
    } catch (e) {
        console.error('[TopUp] 获取充值配置失败:', e);
        return null;
    }
}

// 计算充值金额
async function calculateTopupAmount(amount, topupCode = '', paymentMethod = '') {
    try {
        const payload = { amount: amount, top_up_code: topupCode };
        
        // 根据支付方式选择不同的端点
        let endpoint = '/api/user/amount';
        if (paymentMethod === 'stripe') {
            endpoint = '/api/user/stripe/amount';
        }
        
        console.log('[TopUp] 计算金额:', payload, '端点:', endpoint);
        
        const res = await fetchWithAuth(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(payload)
        });
        
        const json = await res.json();
        console.log('[TopUp] 计算金额响应:', json);
        
        if (json.message === 'success' || json.success) {
            return json.data;
        }
        return null;
    } catch (e) {
        console.error('[TopUp] 计算金额失败:', e);
        return null;
    }
}

// 发起在线支付
async function createTopupPayment(amount, paymentMethod, topupCode = '') {
    try {
        const payload = {
            amount: amount,
            payment_method: paymentMethod,
            top_up_code: topupCode
        };
        
        // 根据支付方式选择不同的端点
        let endpoint = '/api/user/pay';
        if (paymentMethod === 'stripe') {
            endpoint = '/api/user/stripe/pay';
        }
        
        console.log('[TopUp] 发起支付请求:', payload, '端点:', endpoint);
        
        const res = await fetchWithAuth(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(payload)
        });
        
        console.log('[TopUp] 支付响应状态:', res.status);
        
        const json = await res.json();
        console.log('[TopUp] 支付响应JSON:', json);
        
        if (json.message === 'success' || json.success) {
            console.log('[TopUp] 支付成功，返回数据:', json.data);
            return json.data;
        }
        
        console.error('[TopUp] 支付失败，响应:', json);
        showToast(json.message || '发起支付失败', 'error');
        return null;
    } catch (e) {
        console.error('[TopUp] 支付异常:', e);
        showToast('发起支付异常：' + (e.message || '未知错误'), 'error');
        return null;
    }
}

// 兑换充值码
async function redeemTopupCode(code) {
    try {
        const res = await fetchWithAuth('/api/user/topup', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                key: code
            })
        });
        const json = await res.json();
        if (json.success && json.data) {
            return json.data;
        }
        return null;
    } catch (e) {
        console.error('兑换充值码失败:', e);
        showToast('兑换失败：' + (e.message || '未知错误'), 'error');
        return null;
    }
}

// 获取充值历史记录
async function getTopupHistory(page = 1, pageSize = 10) {
    try {
        const res = await fetchWithAuth(`/api/user/topup/self?page=${page}&page_size=${pageSize}`);
        const json = await res.json();
        if (json.success && json.data) {
            return json.data;
        }
        return null;
    } catch (e) {
        console.error('获取充值记录失败:', e);
        return null;
    }
}

// ===== 密码重置功能相关 =====

// 发送密码重置邮件
async function sendPasswordResetEmail(email, turnstileToken = '') {
    try {
        const url = `/api/reset_password?email=${encodeURIComponent(email)}&turnstile=${turnstileToken}`;
        const res = await fetch(url, {
            method: 'GET',
            credentials: 'include'
        });
        const json = await res.json();
        return json;
    } catch (e) {
        console.error('发送密码重置邮件失败:', e);
        return { success: false, message: '网络错误，请稍后重试' };
    }
}

// 重置密码
async function resetPassword(email, token) {
    try {
        const res = await fetch('/api/user/reset', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            credentials: 'include',
            body: JSON.stringify({ email, token })
        });
        const json = await res.json();
        return json;
    } catch (e) {
        console.error('重置密码失败:', e);
        return { success: false, message: '网络错误，请稍后重试' };
    }
}

// ===== 每日签到功能相关 (iteration 5) =====

// 获取签到状态（含本月统计）
async function getCheckinStatus(month = '') {
    try {
        const q = month ? `?month=${encodeURIComponent(month)}` : '';
        const res = await fetchWithAuth('/api/user/checkin' + q, { method: 'GET' });
        const json = await res.json();
        if (json.success && json.data) return json.data;
        return null;
    } catch (e) {
        console.error('[Checkin] 获取签到状态失败:', e);
        return null;
    }
}

// 执行签到，领取当日随机额度奖励
async function doCheckin() {
    try {
        const res = await fetchWithAuth('/api/user/checkin', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}'
        });
        return await res.json();
    } catch (e) {
        console.error('[Checkin] 签到失败:', e);
        return { success: false, message: e.message || '网络错误' };
    }
}

// ===== 修改密码功能相关 =====

// 修改密码
async function changePassword(originalPassword, newPassword) {
    try {
        const res = await fetchWithAuth('/api/user/self', {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                original_password: originalPassword,
                password: newPassword
            })
        });
        
        const json = await res.json();
        return json;
    } catch (e) {
        console.error('修改密码失败:', e);
        return { success: false, message: '网络错误，请稍后重试' };
    }
}

document.addEventListener('languageChanged', () => {
    const pageInfo = document.getElementById('log-page-info');
    if (pageInfo && typeof currentLogPage !== 'undefined' && typeof logTotalPages !== 'undefined') {
        pageInfo.textContent = (typeof getCurrentLanguage === 'function' && getCurrentLanguage() === 'en')
            ? `Page ${currentLogPage} / ${logTotalPages}`
            : `第 ${currentLogPage} / ${logTotalPages} 页`;
    }
});

