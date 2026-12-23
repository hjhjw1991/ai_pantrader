import { notFound } from "next/navigation";
import { DrawerFrame } from "@/components/drawer/DrawerFrame";
import { drawerOf, drawerTabIndex, type DrawerSlug } from "@/lib/ui/drawers";
import { DrawerTabs } from "@/components/drawer/DrawerTabs";
import PositionsView from "@/components/views/PositionsView";
import WatchpoolView from "@/components/views/WatchpoolView";
import ShadowView from "@/components/views/ShadowView";
import MarketView from "@/components/views/MarketView";
import LedgerView from "@/components/views/LedgerView";
import LabView from "@/components/views/LabView";
import SettingsView from "@/components/views/SettingsView";
import PickView from "@/components/views/PickView";

type TabbedView = { labels: string[]; render: (tab: number) => JSX.Element };

/** 带页签的抽屉：只渲染选中的那一页，见 DrawerTabs */
const TABBED: Partial<Record<DrawerSlug, TabbedView>> = {
  positions: { labels: ["持仓与成交", "观察池"], render: t => (t === 0 ? <PositionsView /> : <WatchpoolView />) },
  ledger: { labels: ["台账 / 胜率", "回测实验室"], render: t => (t === 0 ? <LedgerView /> : <LabView />) },
};

const VIEWS: Partial<Record<DrawerSlug, () => JSX.Element>> = {
  shadow: ShadowView,
  market: MarketView,
  settings: SettingsView,
};

/** 抽屉路由的统一出口：@drawer 槽里的每个 page.tsx 只调它 */
export function DrawerContent({ slug, tab, run }: { slug: DrawerSlug; tab?: string | string[]; run?: string | string[] }) {
  const d = drawerOf(slug);
  if (d === null) notFound();
  const tabbed = TABBED[slug];
  let body: JSX.Element;
  if (slug === "pick") {
    body = <PickView run={run} />;
  } else if (tabbed !== undefined) {
    const i = drawerTabIndex(tab, tabbed.labels.length);
    body = <DrawerTabs labels={tabbed.labels} active={i}>{tabbed.render(i)}</DrawerTabs>;
  } else {
    const View = VIEWS[slug]!;
    body = <View />;
  }
  return (
    <DrawerFrame title={d.title} hint={d.hint}>
      {body}
    </DrawerFrame>
  );
}
