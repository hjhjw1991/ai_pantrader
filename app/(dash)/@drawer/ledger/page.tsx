import { DrawerContent } from "@/components/views/DrawerContent";

export const dynamic = "force-dynamic";

export default function Drawer({ searchParams }: { searchParams: { tab?: string | string[] } }) {
  return <DrawerContent slug="ledger" tab={searchParams.tab} />;
}
