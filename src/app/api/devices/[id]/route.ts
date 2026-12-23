import { NextResponse } from "next/server";
import { DeviceInUse, removeDevice } from "@/lib/devices";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  try {
    const ok = await removeDevice(id);
    if (!ok) return NextResponse.json({ ok: false, error: "device not found" }, { status: 404 });
    return NextResponse.json({ ok: true });
  } catch (e) {
    if (e instanceof DeviceInUse) return NextResponse.json({ ok: false, error: e.message }, { status: 409 });
    throw e;
  }
}
