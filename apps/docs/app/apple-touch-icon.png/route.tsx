import { ImageResponse } from "next/og";
import { CardOrb } from "@/components/og/card";

/*
 * The home screen icon, 180x180: the orb of public/icon.svg in the school palette on the light
 * page, with the room iOS keeps around an icon. A route of its own, like the social cards, since
 * the pages live under two root layouts.
 */

export const revalidate = false;

export function GET() {
  return new ImageResponse(
    <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", background: "#ffffff" }}>
      <CardOrb size={132} palette="school" />
    </div>,
    { width: 180, height: 180 },
  );
}
