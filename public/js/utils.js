// 工具函数集

// 格式化日期为 dd/mm/yy HH:MM:SS
function formatDate(timestamp) {
    const date = new Date(timestamp * 1000);
    const day = String(date.getDate()).padStart(2, '0');
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const year = String(date.getFullYear()).slice(-2);
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');
    const seconds = String(date.getSeconds()).padStart(2, '0');
    return `${day}/${month}/${year} ${hours}:${minutes}:${seconds}`;
}

// 识别模型提供商
function getProvider(modelName) {
    const m = modelName.toLowerCase();
    if (m.startsWith('gpt-') || m.startsWith('text-embedding') || m.startsWith('dall-e') || m.startsWith('tts-') || m.startsWith('whisper-')) return 'OpenAI';
    if (m.includes('claude')) return 'Anthropic';
    if (m.includes('gemini') || m.includes('palm')) return 'Google';
    if (m.includes('llama')) return 'Meta';
    if (m.includes('mistral') || m.includes('mixtral')) return 'Mistral AI';
    if (m.includes('deepseek')) return 'DeepSeek';
    if (m.includes('zhipu') || m.includes('glm')) return 'Zhipu';
    if (m.includes('minimax') || m.includes('abab')) return 'MiniMax';
    if (m.includes('grok') || m.startsWith('xai-')) return 'xAI';
    if (m.includes('ernie')) return 'Baidu';
    if (m.includes('qwen')) return 'Alibaba';
    if (m.includes('hunyuan')) return 'Tencent';
    if (m.includes('midjourney') || m.startsWith('mj-')) return 'Midjourney';
    return typeof translateText === 'function' ? translateText('其他模型') : '其他模型';
}

// 渲染状态徽章
function renderStatus(status) {
    const label = status === 1 ? '启用' : '禁用';
    const text = typeof translateText === 'function' ? translateText(label) : label;
    const className = status === 1 ? 'status-enabled' : 'status-disabled';
    return `<span class="status-badge ${className}">${text}</span>`;
}

// 价格格式化：简洁展示 USD 数字，按需要显示更多小数
function formatPrice(value) {
    if (value == null || isNaN(value)) return '';
    // 值通常为美元；对于 >=1 的值保留两位小数，小于1时显示到 6 位以便展示小额费用
    if (value >= 1) return '$' + value.toFixed(2);
    return '$' + value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
}

// 转义 HTML（用于显示来自后端的简单描述，防止 XSS）
function escapeHtml(str) {
    if (!str) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

// 计算模型价格（辅助）
// 如果 quota_type == 1，返回固定价格对象 { kind: 'fixed', price }
// 如果 quota_type == 0，返回按 token 计算的每 1k tokens 价格对象 { kind: 'per1k', price }
// 注意：系统内部有“配额单位”与美元的换算关系（QUOTA_PER_DOLLAR），
// 如果 pricing API 返回的 ratio 是以配额单位表示（quota per token），
// 需要除以 QUOTA_PER_DOLLAR 将其换算为美元后再显示。
const QUOTA_PER_DOLLAR = 500000; // 后端系统中 500000 个配额单位 ≈ $1

function calculateModelPrice(pricingItem, groupRatio = 1.0) {
    if (!pricingItem) return null;
    const quotaType = pricingItem.quota_type;
    const usedGroupRatio = (typeof pricingItem.group_ratio === 'number') ? pricingItem.group_ratio : groupRatio;

    if (quotaType === 1 && typeof pricingItem.model_price === 'number') {
        return { kind: 'fixed', price: pricingItem.model_price * usedGroupRatio };
    }

    // token-based: combine model_ratio 与 completion_ratio
    const modelRatio = pricingItem.model_ratio || 0;
    const completionRatio = pricingItem.completion_ratio || 0;
    const unit = (modelRatio + completionRatio) * usedGroupRatio; // 这里 unit 可能是“美元/token”或“配额单位/ token”

    // 将单位统一为美元后再计算每 1k tokens 的价格
    // 如果 unit 较大（明显是配额单位），除以 QUOTA_PER_DOLLAR 进行换算
    // 为简单稳健，默认我们把 unit 当作配额单位并执行换算（后端若直接返回美元，除以 QUOTA_PER_DOLLAR 会导致数值过小；如需兼容可加入标志位）
    const unitInUsd = unit / QUOTA_PER_DOLLAR;
    const per1k = unitInUsd * 1000;
    return { kind: 'per1k', price: per1k };
}

// 复制到剪贴板
function copyKey(key) {
    navigator.clipboard.writeText(key).then(() => {
        showToast('已复制 Key', 'success');
    }).catch(() => {
        showToast('复制失败，请重试', 'error');
    });
}

// 显示提示消息
function showToast(message, type = 'info', duration = 3000) {
    const container = document.getElementById('toast-container');
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    const text = typeof translateText === 'function' ? translateText(message) : message;
    toast.textContent = text;

    container.appendChild(toast);

    // 自动移除
    if (duration > 0) {
        setTimeout(() => {
            toast.classList.add('remove');
            setTimeout(() => {
                toast.remove();
            }, 300);
        }, duration);
    }

    return toast;
}
