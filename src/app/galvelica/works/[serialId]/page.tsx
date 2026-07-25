import type { Metadata } from "next"
import { notFound } from "next/navigation"
import { getWorkBySerialId } from "@/lib/galvelica"
import { isNumericId } from "@/lib/serial-id"
import { WorkDetailView } from "@/components/galvelica/work-detail"

export const dynamic = "force-dynamic"

export async function generateMetadata({
  params,
}: {
  params: Promise<{ serialId: string }>
}): Promise<Metadata> {
  const { serialId } = await params
  if (!isNumericId(serialId)) return { title: "作品档案 · Galvelica" }
  const work = await getWorkBySerialId(parseInt(serialId, 10))
  if (!work) return { title: "作品档案 · Galvelica" }
  return {
    title: `${work.title} · Galvelica 资料库`,
    description: work.description?.replace(/<[^>]+>/g, "").slice(0, 160) || `${work.originalWork ? work.originalWork + " · " : ""}${work.title} 的同人视觉小说资料`,
    alternates: { canonical: work.href },
  }
}

export default async function GalvelicaWorkDetail({
  params,
}: {
  params: Promise<{ serialId: string }>
}) {
  const { serialId } = await params
  if (!isNumericId(serialId)) notFound()

  const work = await getWorkBySerialId(parseInt(serialId, 10))
  if (!work) notFound()

  return <WorkDetailView work={work} />
}
