// UI 交互函数集

// SVG icons for hamburger and close (kept small & inline)
const HAMBURGER_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="3" y1="7" x2="21" y2="7"></line><line x1="3" y1="12" x2="21" y2="12"></line><line x1="3" y1="17" x2="21" y2="17"></line></svg>';
const CLOSE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';
const isEnglish = () => {
    if (typeof I18n !== 'undefined' && I18n && typeof I18n.isEnglish === 'function') return I18n.isEnglish();
    return typeof getCurrentLanguage === 'function' && getCurrentLanguage() === 'en';
};

// 切换侧边栏（移动设备），并同时更新 toggle 按钮状态与图标
function toggleSidebar() {
    const sidebar = document.getElementById('sidebar');
    const btn = document.querySelector('.mobile-menu-toggle');
    const isOpen = sidebar.classList.toggle('open');

    // toggle visual state on the button and update aria
    if (btn) {
        btn.classList.toggle('open', isOpen);
        btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
        btn.innerHTML = isOpen ? CLOSE_SVG : HAMBURGER_SVG;
    }
}

// 在移动设备上，导航后自动收起侧边栏以改善可用性
function closeSidebarIfMobile() {
    try {
        if (isMobile()) {
            const sidebar = document.getElementById('sidebar');
            const btn = document.querySelector('.mobile-menu-toggle');
            if (sidebar && sidebar.classList.contains('open')) {
                sidebar.classList.remove('open');
                if (btn) {
                    btn.classList.remove('open');
                    btn.setAttribute('aria-expanded', 'false');
                    btn.innerHTML = HAMBURGER_SVG;
                }
                // 将焦点移动到主内容以维持可访问性
                const main = document.querySelector('main') || document.querySelector('.main-content');
                if (main) {
                    if (!main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1');
                    main.focus();
                }
            }
        }
    } catch (e) {
        // 保守处理：若 matchMedia 不可用或发生错误，不阻塞导航
        console.warn('自动收起侧边栏失败：', e);
    }
}

// 是否处于移动视图（用于决定是否需要在导航后自动隐藏侧边栏）
function isMobile() {
    return window.matchMedia('(max-width: 768px)').matches;
}

// 打开新建令牌模态框
function openTokenModal() {
    const modal = document.getElementById('token-modal');
    if (modal) modal.classList.remove('is-hidden');
    // 重置表单
    document.getElementById('token-form').reset();
    // 重置额度输入显示
    const quotaGroup = document.getElementById('quota-input-group');
    if (quotaGroup) quotaGroup.style.display = 'block';
    // 重置金额输入并更新展示
    const usdInput = document.getElementById('token-remain-usd');
    if (usdInput) {
        usdInput.value = '0.00';
    }
    updateQuotaDisplay();
    // Load the caller's usable groups for the token-level group override.
    if (typeof loadTokenGroupOptions === 'function') loadTokenGroupOptions();
    // model-limits 组在简化模式下可能被注释掉，先做存在性检查
    const mlGroup = document.getElementById('model-limits-input-group');
    if (mlGroup) mlGroup.classList.add('is-hidden');
}

// 关闭新建令牌模态框
function closeTokenModal() {
    const modal = document.getElementById('token-modal');
    if (modal) modal.classList.add('is-hidden');
}

// 切换额度输入显示
function toggleQuotaInput() {
    const checkbox = document.getElementById('token-unlimited-quota');
    const quotaInputGroup = document.getElementById('quota-input-group');
    if (!quotaInputGroup) return;
    if (checkbox.checked) {
        quotaInputGroup.style.display = 'none';
    } else {
        quotaInputGroup.style.display = 'block';
    }
    updateQuotaDisplay();
}

// 切换模型限制输入显示
function toggleModelLimitsInput() {
    const checkbox = document.getElementById('token-model-limits-enabled');
    const modelLimitsGroup = document.getElementById('model-limits-input-group');
    if (!checkbox || !modelLimitsGroup) return; // 在简化模式下元素可能不存在
    modelLimitsGroup.classList.toggle('is-hidden', !checkbox.checked);
}

// 根据 USD 输入更新额度显示（全局）
function updateQuotaDisplay() {
    const disp = document.getElementById('token-quota-display');
    const usdInput = document.getElementById('token-remain-usd');
    if (!disp || !usdInput) return;
    const usd = parseFloat(usdInput.value) || 0;
    const units = Math.round(usd * 500000);
    if (isEnglish()) {
        disp.textContent = `Equals ${units.toLocaleString()} credits (approx $${usd.toFixed(2)}, 1 USD = 500,000 credits)`;
    } else {
        disp.textContent = `等于 ${units.toLocaleString()} 额度（约 $${usd.toFixed(2)}，1 USD = 500,000 额度）`;
    }
}

document.addEventListener('languageChanged', () => {
    updateQuotaDisplay();
    const pageInfo = document.getElementById('topup-page-info');
    if (pageInfo && typeof currentTopupPage !== 'undefined' && typeof topupTotalPages !== 'undefined') {
        pageInfo.textContent = isEnglish()
            ? `Page ${currentTopupPage} / ${topupTotalPages}`
            : `第 ${currentTopupPage} / ${topupTotalPages} 页`;
    }
});

// 显示确认模态框，返回 Promise，当用户确认时 resolve，取消时 reject
function showConfirm(message, opts = {}) {
    const modal = document.getElementById('confirm-modal');
    if (!modal) return Promise.reject();
    const titleEl = document.getElementById('confirm-modal-title');
    const msgEl = document.getElementById('confirm-modal-message');
    const confirmBtn = modal.querySelector('.btn-confirm');
    const cancelBtn = modal.querySelector('.btn-modal-cancel');
    const closeBtn = modal.querySelector('.modal-close');

    titleEl.textContent = opts.title || t('请确认');
    msgEl.textContent = message;
    confirmBtn.textContent = opts.confirmText || t('确认');
    cancelBtn.textContent = opts.cancelText || t('取消');

    modal.classList.remove('is-hidden');

    return new Promise((resolve, reject) => {
        // Handlers
        const onConfirm = () => {
            cleanup();
            resolve(true);
        };
        const onCancel = () => {
            cleanup();
            reject(new Error('cancel'));
        };
        const onBackdrop = () => {
            cleanup();
            reject(new Error('cancel'));
        };

        // Ensure we don't accumulate handlers
        confirmBtn.onclick = onConfirm;
        cancelBtn.onclick = onCancel;
        closeBtn.onclick = onCancel;
        modal.querySelector('.modal-backdrop').onclick = onBackdrop;

        confirmBtn.focus();

        function cleanup() {
            modal.classList.add('is-hidden');
            confirmBtn.onclick = null;
            cancelBtn.onclick = null;
            closeBtn.onclick = null;
            modal.querySelector('.modal-backdrop').onclick = null;
        }
    });
}

// 关闭确认模态（外部可调用）
function closeConfirmModal() {
    const modal = document.getElementById('confirm-modal');
    if (!modal) return;
    modal.classList.add('is-hidden');
    const confirmBtn = modal.querySelector('.btn-confirm');
    const cancelBtn = modal.querySelector('.btn-modal-cancel');
    const closeBtn = modal.querySelector('.modal-close');
    if (confirmBtn) confirmBtn.onclick = null;
    if (cancelBtn) cancelBtn.onclick = null;
    if (closeBtn) closeBtn.onclick = null;
    const backdrop = modal.querySelector('.modal-backdrop');
    if (backdrop) backdrop.onclick = null;
}

// 提交新建令牌表单
async function submitTokenForm() {
    const form = document.getElementById('token-form');
    const name = document.getElementById('token-name').value.trim();
    const unlimitedQuota = document.getElementById('token-unlimited-quota').checked;
    // 使用 USD 输入并自动换算为内部额度单位（1 USD = 500,000 单位）
    const remainUsd = parseFloat(document.getElementById('token-remain-usd')?.value) || 0;
    const remainQuota = Math.round(remainUsd * 500000);
    const expiredTimeSelect = document.getElementById('token-expired-time').value;
    // Iteration 21: token-level group (upstream tokens.group). Empty inherits
    // the account's group; the selector is populated from /api/user/groups.
    const group = document.getElementById('token-group')?.value || '';
    // 简化表单交互：模型限制与 IP 限制输入仍保留为隐藏
    // const modelLimitsEnabled = document.getElementById('token-limits-enabled')?.checked;
    // const modelLimitsStr = document.getElementById('token-model-limits')?.value.trim();
    // const allowIps = document.getElementById('token-allow-ips')?.value.trim();

    const modelLimitsEnabled = false;
    const modelLimitsStr = '';
    const allowIps = '';

    // 验证必填字段
    if (!name) {
        showToast('请输入令牌名称', 'error');
        return;
    }

    // 验证额度（现在以 USD 金额输入）
    if (!unlimitedQuota && remainQuota <= 0) {
        showToast('非无限额度时，额度上限必须大于 0', 'error');
        return;
    }

    // 最大值检查（与后端约定的上限一致）
    const MAX_QUOTA = 500000000000;
    if (remainQuota > MAX_QUOTA) {
        showToast('令牌额度过大，请减少额度', 'error');
        return;
    }

    // 模型限制与 IP 限制在简化表单中被禁用（保留原逻辑作为注释）
    // let modelLimits = '';
    // if (modelLimitsEnabled && modelLimitsStr) {
    //     try {
    //         JSON.parse(modelLimitsStr);
    //         modelLimits = modelLimitsStr;
    //     } catch (e) {
    //         showToast('模型限制格式不正确，请输入有效的JSON', 'error');
    //         return;
    //     }
    // }

    // 使用默认空值
    let modelLimits = '';


    // 计算过期时间
    let expiredTime = -1;
    if (expiredTimeSelect !== '-1') {
        const days = parseInt(expiredTimeSelect);
        expiredTime = Math.floor(Date.now() / 1000) + (days * 86400);
    }

    // 禁用提交按钮
    const submitBtn = document.querySelector('.btn-modal-primary');
    submitBtn.disabled = true;
    submitBtn.textContent = t('创建中...');

    try {
        // 调用API创建令牌
        const success = await createToken({
            name,
            remain_quota: unlimitedQuota ? 0 : remainQuota,
            expired_time: expiredTime,
            unlimited_quota: unlimitedQuota,
            // Iteration 21: selected token group (empty = follow account group)
            group: group,
            model_limits_enabled: false,
            model_limits: '',
            allow_ips: '',
            cross_group_retry: false
            // 若需恢复高级选项，替换上方字段为以下（已注释）:
            // model_limits_enabled: modelLimitsEnabled,
            // model_limits: modelLimits,
            // allow_ips: allowIps,
            // group: group,
        });

        if (success) {
            showToast('令牌创建成功', 'success');
            closeTokenModal();
            // 重新加载令牌列表
            loadTokens();
        }
    } finally {
        // 恢复提交按钮
        submitBtn.disabled = false;
        submitBtn.textContent = t('创建令牌');
    }
}

// 切换标签页
function switchTab(tabId) {
    // 更新侧边栏活跃项
    document.querySelectorAll('.nav-item').forEach(el => {
        // 侧栏统一使用 data-nav（见 dashboard.html）；保留 onclick 兼容旧页面。
        const nav = el.dataset.nav;
        const onclickAttr = el.getAttribute('onclick');
        el.classList.toggle('active',
            (nav && nav === tabId) || (!nav && onclickAttr && onclickAttr.includes(`'${tabId}'`)));
    });

    // 更新视图
    const sections = document.querySelectorAll('.view-section');
    sections.forEach(el => el.classList.remove('active'));
    
    let targetView = document.getElementById(`view-${tabId}`);
    
    if (!targetView) {
        // 如果视图不存在，尝试从 pages 目录加载
        const mainContent = document.querySelector('.main-content');
        if (mainContent) {
            fetch(`pages/${tabId}.html`)
                .then(response => {
                    if (!response.ok) throw new Error(`Failed to load page: ${tabId}`);
                    return response.text();
                })
                .then(html => {
                    const tempDiv = document.createElement('div');
                    tempDiv.innerHTML = html.trim();
                    // 页面片段可能以 <style> 开头（例如 playground / security），
                    // 只取 firstElementChild 会丢失真正的容器节点，这里整体插入。
                    const nodes = Array.from(tempDiv.children);
                    const newSection = nodes.find(el => el.tagName !== 'STYLE' && el.tagName !== 'LINK') || null;
                    if (newSection) {
                        const fragment = document.createDocumentFragment();
                        nodes.forEach(el => fragment.appendChild(el));
                        mainContent.appendChild(fragment);
                        newSection.classList.add('active');
                        if (typeof applyI18n === 'function') {
                            applyI18n(newSection);
                        }
                        // 加载数据并通知按需初始化的页面模块（动态插入的页面不会自动执行脚本）
                        initializeTabData(tabId);
                        document.dispatchEvent(new CustomEvent('page-loaded', { detail: { tabId: tabId } }));
                        // 移动端收起侧边栏
                        closeSidebarIfMobile();
                    }
                })
                .catch(err => {
                    console.error('Error loading page:', err);
                    showToast('页面加载失败', 'error');
                });
        }
        return; // 异步加载，提前返回
    } else {
        targetView.classList.add('active');
        initializeTabData(tabId);
    }
    
    // 移动端收起侧边栏
    closeSidebarIfMobile();
}

// 统一处理各标签页的数据加载
function initializeTabData(tabId) {
    if (tabId === 'tokens') loadTokens();
    if (tabId === 'logs') {
        currentLogPage = 1;
        loadLogs(true);
    }
    if (tabId === 'balance') {
        loadUserSelf();
        if (typeof refreshCheckinCard === 'function') refreshCheckinCard();
    }
    if (tabId === 'subscription' && typeof loadSubscriptionPage === 'function') loadSubscriptionPage();
    if (tabId === 'aff') {
        loadUserSelf();
    }
    if (tabId === 'settings') {
        loadSettings();
        if (typeof initAccountTab === 'function') initAccountTab();
    }
    if (tabId === 'security' && typeof loadSecurityPage === 'function') loadSecurityPage();
    if (tabId === 'midjourney') {
        if (typeof resetMjPage === 'function') resetMjPage();
        else if (typeof loadMjTasks === 'function') loadMjTasks();
    }
}

// 确认并删除令牌
async function confirmDeleteToken(id, btnEl) {
    const tokenName = btnEl?.dataset?.tokenName || (isEnglish() ? 'this token' : '此令牌');

    try {
        const confirmMessage = isEnglish()
            ? `Delete ${tokenName}? This action cannot be undone.`
            : `确定要删除令牌：${tokenName} ? 此操作无法撤销。`;
        await showConfirm(confirmMessage, {
            title: isEnglish() ? 'Delete token' : '删除令牌',
            confirmText: isEnglish() ? 'Delete' : '删除',
            cancelText: isEnglish() ? 'Cancel' : '取消'
        });
    } catch (e) {
        // 用户取消
        return;
    }

    // 禁用原按钮并显示处理中状态
    const origText = btnEl.textContent;
    btnEl.disabled = true;
    btnEl.textContent = t('删除中...');

    const success = await deleteToken(id);

    if (success) {
        showToast('令牌已删除', 'success');
        // 重新加载令牌列表
        loadTokens();
    } else {
        // 恢复按钮状态
        btnEl.disabled = false;
        btnEl.textContent = origText;
    }
}

// 改变日志页码
function changeLogPage(delta) {
    const newPage = currentLogPage + delta;
    // console.log('changeLogPage:', { currentLogPage, newPage, delta, logTotalPages });
    
    if (newPage < 1 || newPage > logTotalPages) {
        // console.log('页码超出范围，取消翻页');
        return;
    }
    
    currentLogPage = newPage;
    // console.log('切换到第', currentLogPage, '页');
    renderLogPage();
}
// ===== 充值功能相关UI =====

// 充值历史分页
let currentTopupPage = 1;
let topupTotalPages = 1;

// 支付弹窗轮询相关
let topupPollInterval = null;
let topupPollTimeout = null;
let topupPaymentWindow = null;

// 轮询检查支付状态
async function pollTopupStatus(amount, paymentMethod, maxWaitTime = 5 * 60 * 1000) {
    const pollStartTime = Date.now();
    const pollInterval = 3000; // 每3秒检查一次
    
    console.log('[TopUp] 开始轮询支付状态，最大等待时间:', maxWaitTime / 1000, '秒');
    
    return new Promise((resolve, reject) => {
        topupPollInterval = setInterval(async () => {
            const elapsedTime = Date.now() - pollStartTime;
            
            if (elapsedTime > maxWaitTime) {
                clearInterval(topupPollInterval);
                clearTimeout(topupPollTimeout);
                console.warn('[TopUp] 轮询超时，停止检查');
                reject(new Error('支付超时'));
                return;
            }
            
            try {
                // 获取最近的充值记录
                const history = await getTopupHistory(1, 5);
                
                if (history && history.items && history.items.length > 0) {
                    // 查找匹配当前支付的订单
                    for (const item of history.items) {
                        // 匹配条件：金额相符、支付方式相符、状态成功
                        if (item.amount === amount && 
                            item.payment_method === paymentMethod && 
                            item.status === 'success') {
                            
                            console.log('[TopUp] 检测到支付成功订单:', item);
                            clearInterval(topupPollInterval);
                            clearTimeout(topupPollTimeout);
                            resolve(item);
                            return;
                        }
                    }
                }
            } catch (e) {
                console.error('[TopUp] 轮询时出错:', e);
                // 继续轮询，不中断
            }
        }, pollInterval);
        
        // 设置超时保险
        topupPollTimeout = setTimeout(() => {
            clearInterval(topupPollInterval);
            console.warn('[TopUp] 轮询超时（保险机制）');
            reject(new Error('支付超时'));
        }, maxWaitTime);
    });
}

// 打开充值模态框
async function openTopupModal() {
    console.log('[TopUp] 打开充值模态框');
    
    const modal = document.getElementById('topup-modal');
    const methodsContainer = document.getElementById('topup-payment-methods');
    
    // 获取充值配置
    const topupInfo = await getTopupInfo();
    if (!topupInfo) {
        console.error('[TopUp] 充值配置获取失败');
        showToast('获取充值配置失败', 'error');
        return;
    }
    
    console.log('[TopUp] 充值配置已加载:', topupInfo);

    // 生成支付方式按钮
    if (methodsContainer && topupInfo.pay_methods) {
        methodsContainer.innerHTML = topupInfo.pay_methods.map(method => `
            <button type="button" class="topup-method-btn" data-method="${method.type}">
                ${method.name}
            </button>
        `).join('');
        console.log('[TopUp] 支付方式按钮已生成');
    }

    // 保存配置到window用于后续使用
    window.topupConfig = topupInfo;
    
    // 重置表单
    switchTopupTab('pay');
    document.getElementById('topup-form').reset();
    document.getElementById('topup-amount').value = '';
    document.getElementById('topup-coupon').value = '';
    document.getElementById('topup-code').value = '';
    document.querySelectorAll('.topup-amount-btn').forEach(btn => {
        btn.classList.remove('is-selected');
    });
    
    // 初始化选择的支付方式为空
    window.selectedPaymentMethod = null;
    
    // 添加金额输入事件监听，实时验证和更新预览
    const amountInput = document.getElementById('topup-amount');
    if (amountInput) {
        // 移除之前的事件监听器以避免重复绑定
        const newAmountInput = amountInput.cloneNode(true);
        amountInput.parentNode.replaceChild(newAmountInput, amountInput);
        
        // 添加 input 事件监听器
        newAmountInput.addEventListener('input', function() {
            updateTopupPreview();
        });
    }
    
    modal.classList.remove('is-hidden');
}

// 关闭充值模态框
function closeTopupModal() {
    const modal = document.getElementById('topup-modal');
    if (modal) modal.classList.add('is-hidden');
}

// 切换充值标签卡
function switchTopupTab(tab) {
    // 隐藏所有标签内容
    document.querySelectorAll('.topup-tab-content').forEach(el => {
        el.classList.add('is-hidden');
    });
    
    // 取消所有标签按钮的active状态
    document.querySelectorAll('.topup-tab-btn').forEach(btn => {
        btn.classList.remove('active');
    });
    
    // 显示选中的标签内容
    const content = document.getElementById(`tab-${tab}`);
    if (content) {
        content.classList.remove('is-hidden');
    }
    
    // 设置选中标签按钮的样式
    document.querySelectorAll('.topup-tab-btn').forEach(btn => {
        if (btn.dataset.tab === tab) {
            btn.classList.add('active');
        }
    });
    
    window.currentTopupTab = tab;
}

// 选择充值金额
function selectTopupAmount(amount) {
    document.getElementById('topup-amount').value = amount;
    updateTopupPreview();
    
    // 高亮选中的按钮 - 精确匹配 ¥{amount}
    document.querySelectorAll('.topup-amount-btn').forEach(btn => {
        const btnAmount = parseInt(btn.dataset.amount, 10);
        btn.classList.toggle('is-selected', btnAmount === amount);
    });
}

// 选择支付方式
function selectPaymentMethod(method, btnEl) {
    window.selectedPaymentMethod = method;
    
    // 更新按钮样式
    document.querySelectorAll('.topup-method-btn').forEach(btn => {
        btn.classList.toggle('is-selected', btn === btnEl);
    });
}

// 更新充值预览（金额计算）
async function updateTopupPreview() {
    const amountInput = document.getElementById('topup-amount');
    const amount = parseInt(amountInput.value) || 0;
    const paymentMethod = window.selectedPaymentMethod || '';
    
    if (amount <= 0) {
        document.getElementById('topup-pay-amount').textContent = 'HKD 0.00';
        document.getElementById('topup-discount-info').textContent = '';
        return;
    }
    
    // 验证输入是否是5的倍数
    if (amount % 5 !== 0) {
        document.getElementById('topup-discount-info').textContent = t('警告: 金额必须是5的倍数');
        return;
    }
    
    // 清除警告信息
    document.getElementById('topup-discount-info').textContent = '';
    
    // 获取优惠码
    const couponCode = document.getElementById('topup-coupon').value || '';
    
    // 调用API计算金额，传入支付方式
    const payAmount = await calculateTopupAmount(amount, couponCode, paymentMethod);
    
    if (payAmount) {
        document.getElementById('topup-pay-amount').textContent = `HKD ${parseFloat(payAmount).toFixed(2)}`;
        
        // 显示汇率信息
        const config = window.topupConfig;
        if (config && config.discount) {
            const discountRate = config.discount[amount];
            if (discountRate) {
                document.getElementById('topup-discount-info').textContent = t(`享受 ${(discountRate * 100).toFixed(0)}% 优惠`);
            }
        }
    }
}

// 提交充值表单
async function submitTopupForm() {
    const currentTab = window.currentTopupTab || 'pay';
    
    console.log('[TopUp] 提交表单，当前标签:', currentTab);
    
    if (currentTab === 'pay') {
        // 在线支付流程
        const amount = parseInt(document.getElementById('topup-amount').value) || 0;
        const paymentMethod = window.selectedPaymentMethod;
        const couponCode = document.getElementById('topup-coupon').value || '';
        
        console.log('[TopUp] 支付参数:', { amount, paymentMethod, couponCode });
        
        // 验证
        if (amount <= 0) {
            showToast('请输入充值金额', 'error');
            return;
        }
        
        // 验证金额是否是5的倍数
        if (amount % 5 !== 0) {
            showToast('HKD金额必须是5的倍数（如: 5, 10, 15, 20...)。', 'error');
            return;
        }
        
        if (!paymentMethod) {
            showToast('请选择支付方式', 'error');
            return;
        }
        
        const config = window.topupConfig;
        if (!config) {
            console.error('[TopUp] 配置未加载');
            showToast('配置加载失败', 'error');
            return;
        }
        
        if (amount < config.min_topup) {
            showToast(`最小充值金额为 HKD${config.min_topup}`, 'error');
            return;
        }
        
        console.log('[TopUp] 参数验证通过，准备发起支付');
        
        // 发起支付
        const submitBtn = document.getElementById('topup-submit-btn');
        const origText = submitBtn.textContent;
        submitBtn.disabled = true;
        submitBtn.textContent = t('处理中...');
        
        const paymentInfo = await createTopupPayment(amount, paymentMethod, couponCode);
        
        if (paymentInfo) {
            console.log('[TopUp] 获取支付链接成功:', paymentInfo);
            
            let payUrl = null;
            
            // 根据支付方式处理不同的响应格式
            if (paymentMethod === 'stripe' && paymentInfo.pay_link) {
                payUrl = paymentInfo.pay_link;
                console.log('[TopUp] Stripe支付链接:', payUrl);
            } else if (paymentInfo.url && paymentInfo.data) {
                payUrl = `${paymentInfo.url}?${paymentInfo.data}`;
                console.log('[TopUp] 通用支付链接:', payUrl);
            } else {
                console.error('[TopUp] 无法识别的支付响应格式:', paymentInfo);
                showToast('支付响应格式错误', 'error');
                submitBtn.disabled = false;
                submitBtn.textContent = origText;
                return;
            }
            
            console.log('[TopUp] 打开支付窗口:', payUrl);
            
            // 打开弹窗而不是直接跳转
            topupPaymentWindow = window.open(payUrl, 'topup_payment', 'width=800,height=600,resizable=yes,scrollbars=yes');
            
            if (!topupPaymentWindow) {
                console.error('[TopUp] 弹窗被浏览器阻止');
                showToast('请允许弹窗，然后重试', 'error');
                submitBtn.disabled = false;
                submitBtn.textContent = origText;
                return;
            }
            
            console.log('[TopUp] 弹窗已打开，开始轮询支付状态');
            
            // 主窗口轮询检查支付状态
            try {
                const paidOrder = await pollTopupStatus(amount, paymentMethod);
                
                console.log('[TopUp] 支付成功，订单信息:', paidOrder);
                showToast('充值成功！', 'success');
                
                // 关闭支付弹窗
                if (topupPaymentWindow && !topupPaymentWindow.closed) {
                    topupPaymentWindow.close();
                }
                
                // 关闭充值模态框
                closeTopupModal();
                
                // 刷新用户余额
                await loadUserSelf();
                
                // 如果已显示充值记录，刷新记录列表
                const historyContainer = document.getElementById('topup-history-container');
                if (historyContainer && !historyContainer.classList.contains('is-hidden')) {
                    await loadTopupHistory(1);
                }
                
            } catch (e) {
                console.error('[TopUp] 支付检查失败:', e);
                showToast('支付已提交，请稍候检查订单状态', 'info');
                
                // 关闭弹窗但保留模态框，用户可以手动刷新
                if (topupPaymentWindow && !topupPaymentWindow.closed) {
                    topupPaymentWindow.close();
                }
            } finally {
                submitBtn.disabled = false;
                submitBtn.textContent = origText;
            }
        } else {
            console.error('[TopUp] 支付失败');
            showToast('发起支付失败，请重试', 'error');
            submitBtn.disabled = false;
            submitBtn.textContent = origText;
        }
    } else {
        // 兑换充值码流程
        const code = document.getElementById('topup-code').value.trim();
        
        if (!code) {
            showToast('请输入充值码', 'error');
            return;
        }
        
        const submitBtn = document.getElementById('topup-submit-btn');
        const origText = submitBtn.textContent;
        submitBtn.disabled = true;
        submitBtn.textContent = t('兑换中...');
        
        const amount = await redeemTopupCode(code);
        
        if (amount) {
            showToast(`兑换成功！获得 ${amount} 额度`, 'success');
            closeTopupModal();
            loadUserSelf(); // 刷新用户余额
        } else {
            submitBtn.disabled = false;
            submitBtn.textContent = origText;
        }
    }
}

// 显示充值历史
async function showTopupHistory() {
    const container = document.getElementById('topup-history-container');
    const tbody = document.getElementById('topup-history-body');
    
    // 显示容器
    container.classList.remove('is-hidden');
    tbody.innerHTML = `<tr><td colspan="6" class="table-empty-cell">${t('加载中...')}</td></tr>`;
    
    // 加载数据
    currentTopupPage = 1;
    await loadTopupHistory();
}

// 加载充值历史数据
async function loadTopupHistory(page = 1) {
    const tbody = document.getElementById('topup-history-body');
    const pagination = document.getElementById('topup-pagination');
    
    const data = await getTopupHistory(page, 10);
    
    if (!data) {
        tbody.innerHTML = `<tr><td colspan="6" class="table-empty-cell">${t('加载失败')}</td></tr>`;
        return;
    }
    
    if (data.items && data.items.length > 0) {
        tbody.innerHTML = data.items.map(item => `
            <tr>
                <td>${new Date(item.create_time * 1000).toLocaleString('zh-CN')}</td>
                <td>${(item.amount).toLocaleString()} 额度</td>
                <td>¥${parseFloat(item.money).toFixed(2)}</td>
                <td>${getPaymentMethodName(item.payment_method)}</td>
                <td class="table-mono-cell">${item.trade_no}</td>
                <td>${getStatusBadge(item.status)}</td>
            </tr>
        `).join('');
    } else {
        tbody.innerHTML = `<tr><td colspan="6" class="table-empty-cell">${t('暂无充值记录')}</td></tr>`;
    }
    
    // 更新分页
    currentTopupPage = data.page || 1;
    topupTotalPages = Math.ceil((data.total || 0) / (data.page_size || 10));
    
    if (topupTotalPages > 1) {
        pagination.classList.remove('is-hidden');
        document.getElementById('topup-page-info').textContent = isEnglish()
            ? `Page ${currentTopupPage} / ${topupTotalPages}`
            : `第 ${currentTopupPage} / ${topupTotalPages} 页`;
        document.getElementById('topup-prev-btn').disabled = (currentTopupPage <= 1);
        document.getElementById('topup-next-btn').disabled = (currentTopupPage >= topupTotalPages);
    } else {
        pagination.classList.add('is-hidden');
    }
}

// 充值历史分页导航
function prevTopupPage() {
    if (currentTopupPage > 1) {
        currentTopupPage--;
        loadTopupHistory(currentTopupPage);
    }
}

function nextTopupPage() {
    if (currentTopupPage < topupTotalPages) {
        currentTopupPage++;
        loadTopupHistory(currentTopupPage);
    }
}

// 支付方式名称转换
function getPaymentMethodName(method) {
    const zh = {
        'alipay': '支付宝',
        'wxpay': '微信支付',
        'stripe': 'Stripe',
        'creem': 'Creem'
    };
    const en = {
        'alipay': 'Alipay',
        'wxpay': 'WeChat Pay',
        'stripe': 'Stripe',
        'creem': 'Creem'
    };
    return (isEnglish() ? en[method] : zh[method]) || method;
}

// 订单状态徽章
function getStatusBadge(status) {
    const statusMap = isEnglish()
        ? { 'pending': 'Pending', 'success': 'Completed', 'failed': 'Failed' }
        : { 'pending': '待支付', 'success': '已完成', 'failed': '已失败' };
    const statusText = statusMap[status] || status;
    return `<span class="status-badge ${status}">${statusText}</span>`;
}

// 复制邀请链接
function copyAffLink() {
    const input = document.getElementById('aff-link-input');
    const loadingValues = ['加载中...', t('加载中...')];
    if (input && input.value && !loadingValues.includes(input.value)) {
        navigator.clipboard.writeText(input.value).then(() => {
            showToast('邀请链接已复制', 'success');
        }).catch(() => {
            showToast('复制失败，请重试', 'error');
        });
    }
}

// 复制邀请码
function copyAffCode() {
    const el = document.getElementById('aff-code-display');
    if (el && el.textContent && el.textContent !== '--') {
        navigator.clipboard.writeText(el.textContent).then(() => {
            showToast('邀请码已复制', 'success');
        }).catch(() => {
            showToast('复制失败，请重试', 'error');
        });
    }
}

// 处理邀请返利划转
async function handleAffTransfer() {
    try {
        // 先获取最新数据以确认额度
        const res = await fetchWithAuth('/api/user/self');
        const json = await res.json();
        const user = json.data;
        
        if (!user || user.aff_quota <= 0) {
            showToast('当前没有可划转的收益', 'error');
            return;
        }

        const quotaToTransfer = user.aff_quota;
        const amount = (quotaToTransfer / 500000).toFixed(2);
        const confirmMsg = isEnglish()
            ? `Transfer $${amount} rewards to your balance?`
            : `确定要划转 $${amount} 收益到余额吗？`;
        
        try {
            await showConfirm(confirmMsg, { title: isEnglish() ? 'Transfer rewards' : '提取收益', confirmText: isEnglish() ? 'Transfer' : '确认划转' });
        } catch (e) { return; }

        const transferRes = await fetchWithAuth('/api/user/aff_transfer', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ quota: quotaToTransfer })
        });
        
        const result = await transferRes.json();
        if (result.success) {
            showToast('划转成功', 'success');
            loadUserSelf(); // 刷新余额和统计
        } else {
            showToast(result.message || '划转失败', 'error');
        }
    } catch (e) {
        console.error('Transfer error:', e);
        showToast('操作失败，请重试', 'error');
    }
}
