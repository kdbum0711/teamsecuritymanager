import { NextResponse } from "next/server"
import { supabase } from "@/lib/supabase"
import { google } from "googleapis"
import { format, addDays, parseISO } from "date-fns"
import { toZonedTime } from "date-fns-tz"
import { hasValidCronSecret, hasManagerSession, unauthorizedResponse } from "@/lib/cron-auth"

export async function POST(req: Request) {
  // 1. 보안: 스케줄러 토큰(CRON_SECRET) 또는 관리자/보안 담당자 로그인 세션 확인
  if (!hasValidCronSecret(req) && !(await hasManagerSession())) {
    return unauthorizedResponse()
  }

  const calendarId = process.env.GOOGLE_CALENDAR_ID
  const serviceAccountJsonStr = process.env.GOOGLE_SERVICE_ACCOUNT_JSON
  const apiKey = process.env.GOOGLE_CALENDAR_API_KEY

  if (!calendarId) {
    return NextResponse.json({ success: false, error: "GOOGLE_CALENDAR_ID is not set" }, { status: 400 })
  }

  try {
    let calendar;
    
    // 2. 구글 캘린더 클라이언트 초기화
    if (serviceAccountJsonStr) {
      // 서비스 계정 방식 (Private 캘린더 지원)
      const credentials = JSON.parse(serviceAccountJsonStr)
      const auth = new google.auth.GoogleAuth({
        credentials,
        scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
      })
      calendar = google.calendar({ version: 'v3', auth })
    } else if (apiKey) {
      // API Key 방식 (Public 캘린더 전용)
      calendar = google.calendar({ version: 'v3', auth: apiKey })
    } else {
      return NextResponse.json({ success: false, error: "No Google credentials provided (API Key or Service Account)" }, { status: 400 })
    }

    // 3. 이벤트 조회 (오늘부터 30일 뒤까지)
    const timeMin = new Date().toISOString()
    const timeMax = addDays(new Date(), 30).toISOString()

    const res = await calendar.events.list({
      calendarId,
      timeMin,
      timeMax,
      singleEvents: true,
      orderBy: 'startTime',
    })

    const events = res.data.items || []
    if (events.length === 0) {
      return NextResponse.json({ success: true, message: "No events found", synced: 0 })
    }

    // 4. 유저 목록 가져오기
    const { data: users } = await supabase.from('users').select('id, name').eq('is_active', true)
    if (!users || users.length === 0) {
      return NextResponse.json({ success: true, message: "No active users found", synced: 0 })
    }

    let syncedCount = 0

    // 5. 부재 일정 키워드 정의 ('반차'는 보안점검 대상이므로 부재 예외에서 제외)
    const absenceKeywords = ['연차', '휴가', '출장', '교육', '예비군', '공가', '병가', '휴무', '오프', '외근']

    // 이름에서 성을 제외한 '이름(Given Name)'만 추출하는 함수
    const getGivenName = (fullName: string) => {
      if (!fullName || fullName.length <= 2) return fullName; // 외자 이름 등은 그대로 사용
      const doubleSurnames = ["남궁", "황보", "제갈", "사공", "선우", "서문", "독고", "동방"];
      for (const ds of doubleSurnames) {
        if (fullName.startsWith(ds)) return fullName.substring(2);
      }
      return fullName.substring(1);
    }

    // 6. 기존 연동된 부재 일정 초기화 (오늘 이후 종료되는 캘린더 연동 일정 모두 삭제)
    // 캘린더에서 일정이 삭제/취소되었을 때 시스템에도 반영하기 위함
    const todayFmt = format(toZonedTime(new Date(), 'Asia/Seoul'), "yyyy-MM-dd")
    await supabase
      .from('exceptions')
      .delete()
      .like('reason', '[캘린더연동]%')
      .gte('end_date', todayFmt)

    // 7. 이벤트 파싱 및 예외 일정 새로 등록
    for (const event of events) {
      const summary = event.summary || ""
      const description = event.description || ""
      const fullText = `${summary} ${description}`

      // 텍스트에 부재 키워드가 하나라도 포함되어 있는지 확인 (일반 회의 등 제외)
      const hasKeyword = absenceKeywords.some(kw => fullText.includes(kw))
      if (!hasKeyword) continue

      // 제목이나 내용에서 유저 이름(풀네임 또는 이름만) 찾기 (여러 명일 수 있음)
      const matchedUsers = users.filter(u => {
        const givenName = getGivenName(u.name);
        // 풀네임 포함되거나, 이름(Given Name)만 포함되어도 매칭
        return fullText.includes(u.name) || (givenName && fullText.includes(givenName));
      });

      if (matchedUsers.length === 0) continue

      // 시작/종료 날짜 추출 (종일 일정은 date, 시간 일정은 dateTime)
      let startDateStr = event.start?.date || event.start?.dateTime
      let endDateStr = event.end?.date || event.end?.dateTime

      if (!startDateStr || !endDateStr) continue

      // KST 기준으로 포맷팅 (YYYY-MM-DD)
      const startKst = toZonedTime(startDateStr, 'Asia/Seoul')
      // 구글 캘린더 종일 일정의 종료일은 +1일로 설정되므로 보정 처리
      const endKstRaw = toZonedTime(endDateStr, 'Asia/Seoul')
      let endKst = endKstRaw;
      if (event.end?.date) {
         // 종일 일정인 경우 실제 마지막 날짜는 종료일 - 1일
         endKst = addDays(endKstRaw, -1)
      }

      const startFmt = format(startKst, "yyyy-MM-dd")
      const endFmt = format(endKst, "yyyy-MM-dd")

      for (const matchedUser of matchedUsers) {
        // 이미 방금 삭제 후 재등록하는 것이므로 중복 체크를 할 필요는 없지만, 
        // 캘린더 내에 중복된 일정이 있을 수 있으므로 안전하게 upsert 또는 중복 확인 후 insert
        const { data: existing } = await supabase
          .from('exceptions')
          .select('id')
          .eq('user_id', matchedUser.id)
          .eq('start_date', startFmt)
          .eq('end_date', endFmt)
          .single()

        if (!existing) {
          await supabase.from('exceptions').insert({
            user_id: matchedUser.id,
            start_date: startFmt,
            end_date: endFmt,
            reason: `[캘린더연동] ${summary}`
          })
          syncedCount++
        }
      }
    }

    return NextResponse.json({ success: true, message: "Synced successfully", synced: syncedCount })
  } catch (error: any) {
    console.error("Google Calendar Sync Error:", error)
    return NextResponse.json({ success: false, error: error.message }, { status: 500 })
  }
}

// Vercel Cron 은 GET 으로 호출한다
export async function GET(req: Request) {
  return POST(req)
}

// 카카오 발송·캘린더 동기화가 기본 실행 제한(10초)을 넘길 수 있어 여유를 둔다
export const maxDuration = 60
