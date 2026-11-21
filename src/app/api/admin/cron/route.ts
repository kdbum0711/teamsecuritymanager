import { NextResponse } from "next/server"
import { getServerSession } from "next-auth"
import { authOptions } from "@/lib/auth"

// 발송 시각은 vercel.json 의 Cron Jobs 설정으로 관리한다 (실제 트리거는 Vercel Cron)
const CONFIG_PATH = "vercel.json"

const CRON_PATHS: Record<string, string> = {
  remind: "/api/cron/remind",
  manager: "/api/cron/manager-report",
}

const DEFAULT_TIMES: Record<string, string> = {
  remind: "17:00",
  manager: "19:00",
}

type GithubConfig = { owner: string; repo: string; token: string }
type CronEntry = { path: string; schedule: string }
type VercelConfig = { crons?: CronEntry[]; [key: string]: unknown }

function getGithubConfig(): GithubConfig | null {
  const owner = process.env.GITHUB_OWNER
  const repo = process.env.GITHUB_REPO
  const token = process.env.GITHUB_TOKEN
  if (!owner || !repo || !token) return null
  return { owner, repo, token }
}

async function fetchVercelConfig(cfg: GithubConfig) {
  const res = await fetch(`https://api.github.com/repos/${cfg.owner}/${cfg.repo}/contents/${CONFIG_PATH}`, {
    headers: { Authorization: `Bearer ${cfg.token}`, Accept: "application/vnd.github+json" },
    cache: 'no-store'
  })
  if (!res.ok) return null

  const fileData = await res.json()
  const config: VercelConfig = JSON.parse(Buffer.from(fileData.content, 'base64').toString('utf8'))
  if (!Array.isArray(config.crons)) config.crons = []
  return { sha: fileData.sha as string, config }
}

// KST 'HH:MM' → UTC cron (Vercel Cron 은 UTC 기준)
function kstToCron(time: string) {
  const [hourStr, minStr] = time.split(':')
  const hour = parseInt(hourStr, 10)
  const minute = parseInt(minStr, 10)
  if (isNaN(hour) || isNaN(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
  const utcHour = (hour - 9 + 24) % 24
  return `${minute} ${utcHour} * * *`
}

// UTC cron → KST 'HH:MM'
function cronToKst(schedule: string) {
  const parts = schedule.trim().split(/\s+/)
  if (parts.length !== 5) return null
  const minute = parseInt(parts[0], 10)
  const hour = parseInt(parts[1], 10)
  if (isNaN(hour) || isNaN(minute)) return null
  const kstHour = (hour + 9) % 24
  return `${String(kstHour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

export async function POST(req: Request) {
  const session = await getServerSession(authOptions)
  if ((session?.user as any)?.role !== 'admin') return NextResponse.json({ error: "Unauthorized" }, { status: 403 })

  const { time, type } = await req.json() // type: 'remind' | 'manager'
  if (!time) return NextResponse.json({ error: "Time is required" }, { status: 400 })

  const cronPath = CRON_PATHS[type || 'remind']
  if (!cronPath) return NextResponse.json({ error: "Unknown type" }, { status: 400 })

  const cronExpr = kstToCron(time)
  if (!cronExpr) return NextResponse.json({ error: "Invalid time format" }, { status: 400 })

  const cfg = getGithubConfig()
  if (!cfg) {
    return NextResponse.json({ error: "GitHub credentials not configured" }, { status: 500 })
  }

  const file = await fetchVercelConfig(cfg)
  if (!file) return NextResponse.json({ error: "Failed to fetch vercel.json" }, { status: 500 })

  const crons = file.config.crons as CronEntry[]
  const existing = crons.find(c => c.path === cronPath)
  if (existing) {
    existing.schedule = cronExpr
  } else {
    crons.push({ path: cronPath, schedule: cronExpr })
  }
  file.config.crons = crons

  const putRes = await fetch(`https://api.github.com/repos/${cfg.owner}/${cfg.repo}/contents/${CONFIG_PATH}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      Accept: "application/vnd.github+json",
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      message: `Update ${type || 'remind'} cron schedule to ${time} KST`,
      content: Buffer.from(JSON.stringify(file.config, null, 2) + '\n').toString('base64'),
      sha: file.sha
    })
  })

  if (!putRes.ok) return NextResponse.json({ error: "Failed to update vercel.json" }, { status: 500 })

  return NextResponse.json({ success: true, cron: cronExpr })
}

export async function GET(req: Request) {
  const session = await getServerSession(authOptions)
  if ((session?.user as any)?.role !== 'admin') return NextResponse.json({ error: "Unauthorized" }, { status: 403 })

  const type = new URL(req.url).searchParams.get('type') || 'remind'
  const cronPath = CRON_PATHS[type]
  if (!cronPath) return NextResponse.json({ error: "Unknown type" }, { status: 400 })

  const cfg = getGithubConfig()
  if (!cfg) return NextResponse.json({ time: DEFAULT_TIMES[type] })

  try {
    const file = await fetchVercelConfig(cfg)
    const entry = file?.config.crons?.find(c => c.path === cronPath)
    const time = entry ? cronToKst(entry.schedule) : null
    if (time) return NextResponse.json({ time })
  } catch (e) {
    console.error(e)
  }
  return NextResponse.json({ time: DEFAULT_TIMES[type] })
}
