"""Windows exe 删卡后自卸载参考实现（逻辑层，平台动作经注入）。
触发：仅服务端明确 deregistered（删卡/注销）信号持续确认后；
网络故障/5xx/凭据过期永不触发；任一 OK 信号重置计数。"""
OK,NETWORK,SERVER_ERROR,AUTH_EXPIRED,DEREGISTERED="ok","network","server_error","auth_expired","deregistered"
STOP_RECONNECT,REMOVE_AUTOSTART,REMOVE_CREDENTIALS,PURGE_DATA,SCHEDULE_SELF_DELETE,WRITE_MARKER=(
 "stop_reconnect","remove_autostart","remove_credentials","purge_data","schedule_self_delete","write_marker")
MIN_CONFIRM=3        # 至少 3 次 deregistered
MIN_SPAN_S=600       # 且跨度 >=10min，防误删/服务端抖动瞬时误报

def should_uninstall(signals):
    run=[]
    for kind,at in signals:
        if kind==OK: run=[]
        elif kind==DEREGISTERED: run.append(at)
    return len(run)>=MIN_CONFIRM and (run[-1]-run[0])>=MIN_SPAN_S

def cleanup_plan(purge_data=False):
    plan=[STOP_RECONNECT,REMOVE_AUTOSTART,REMOVE_CREDENTIALS]
    if purge_data: plan.append(PURGE_DATA)
    # 自删必须在凭据/自启动清理之后、完成标记最后（标记在=已卸载，幂等判据）
    return plan+[SCHEDULE_SELF_DELETE,WRITE_MARKER]

def run(fs,purge_data=False):
    """幂等：已完成步跳过；任一步失败→告警并停（不自删、不写标记），修复后重跑续做。"""
    for step in cleanup_plan(purge_data):
        if fs.is_done(step): continue
        try: fs.do(step)
        except Exception as e:
            fs.alert(f"self-uninstall failed at {step}: {e}")
            raise
