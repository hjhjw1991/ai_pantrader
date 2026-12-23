import { DrawerContent } from "@/components/views/DrawerContent";

export const dynamic = "force-dynamic";

export default function Drawer({ searchParams }: { searchParams: { run?: string | string[] } }) {
  return <DrawerContent slug="pick" run={searchParams.run} />;
}
