/**
 * 页面软刷新的合并器。
 *
 * router.refresh() 会在服务端把整张作战台重算一遍（信号引擎、情绪、K 线……真实库上 0.35–2.5 秒）。
 * 触发源却有好几个：SSE 的 data、**每一条** notify、兜底定时器。一轮采集后常常是
 * data + 几条通知在同一个 3 秒轮询里一起到，以前就是背靠背几次整页重算，界面一卡一卡。
 *
 * 规则：
 *   - 窗口内（delayMs）的多次请求合并成一次；
 *   - 标签页在后台时不刷（没人看，白算），记一笔，切回前台时补刷一次；
 *   - 卸载时取消未执行的刷新。
 *
 * 纯逻辑、不依赖 React，便于测试。
 */
export interface RefreshCoalescer {
  request(): void;
  onVisible(): void;
  dispose(): void;
}

export function createRefreshCoalescer(o: {
  refresh: () => void;
  delayMs: number;
  isHidden: () => boolean;
}): RefreshCoalescer {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let deferred = false;

  const fire = () => {
    timer = null;
    if (o.isHidden()) { deferred = true; return; }
    deferred = false;
    o.refresh();
  };

  return {
    request() {
      if (timer !== null) return;
      timer = setTimeout(fire, o.delayMs);
    },
    onVisible() {
      if (!deferred || o.isHidden()) return;
      deferred = false;
      o.refresh();
    },
    dispose() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      deferred = false;
    },
  };
}
