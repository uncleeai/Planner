import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getEventStatus, slotEndMs, type EventRow, type Slot, type Vote } from '@/lib/types';

// Dane dla widgetu na ekran główny (np. widget w aplikacji Claude). Widget nie ma
// sesji Supabase, więc wchodzi prywatnym tokenem: GET /api/widget?token=…[&user=…].
// `user` = nazwa z paczki (bez wielkości liter) albo id konta — dokłada „czekają na
// Twój głos". Bazę czytamy kluczem secret (`sb_secret_…`, dawny service_role; tylko
// serwer, Vercel → Environment Variables: WIDGET_TOKEN + SUPABASE_SECRET_KEY). Klucz idzie
// samym nagłówkiem `apikey` — `sb_` w Authorization Supabase odrzuca. Tylko odczyt, bez zdjęć.
export const dynamic = 'force-dynamic';

const HEADERS = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'private, max-age=60' };
const TZ = 'Europe/Warsaw';

function sameToken(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// Ile dni (kalendarzowych, czas polski) zostało do daty — 0 = dziś.
function daysUntil(iso: string, now: Date) {
  const day = (d: Date) => Date.parse(d.toLocaleDateString('en-CA', { timeZone: TZ }));
  return Math.round((day(new Date(iso)) - day(now)) / 86_400_000);
}

export async function GET(req: Request) {
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
  const service = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const secret = process.env.WIDGET_TOKEN ?? '';
  if (!base || !service || !secret) {
    return NextResponse.json({ error: 'Widget nie jest skonfigurowany.' }, { status: 503, headers: HEADERS });
  }
  const url = new URL(req.url);
  const token = url.searchParams.get('token') ?? req.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
  if (!sameToken(token, secret)) {
    return NextResponse.json({ error: 'Zły token.' }, { status: 401, headers: HEADERS });
  }

  const get = async <T,>(path: string): Promise<T[]> => {
    const res = await fetch(`${base}/rest/v1/${path}`, {
      headers: { apikey: service },
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`${path.split('?')[0]}: ${res.status}`);
    return res.json();
  };

  let events: EventRow[], slots: Slot[], votes: Vote[], profiles: { id: string; display_name: string }[];
  try {
    [events, slots, votes, profiles] = await Promise.all([
      get<EventRow>('events?select=id,title,emoji,location,confirmed_slot_id,confirmed_at'),
      get<Slot>('slots?select=id,event_id,starts_at,ends_at,all_day'),
      get<Vote>('votes?select=event_id,slot_id,user_id,availability,created_at'),
      get<{ id: string; display_name: string }>('profiles?select=id,display_name'),
    ]);
  } catch (e) {
    return NextResponse.json({ error: `Baza nie odpowiada (${(e as Error).message}).` }, { status: 502, headers: HEADERS });
  }

  const who = (url.searchParams.get('user') ?? '').trim().toLowerCase();
  const me = who ? profiles.find((p) => p.id === who || p.display_name.toLowerCase() === who) : undefined;
  const memberIds = profiles.map((p) => p.id);
  const now = new Date();
  const nowMs = now.getTime();

  const upcoming = [];
  const open = [];
  // Do wyboru „hero" jak na dashboardzie: najbliższy żywy termin + czy czeka na mój głos.
  const rank = new Map<string, { near: number; needsVote: boolean }>();
  let lastPlayedMs = 0; // koniec ostatniego odbytego wypadu — licznik „dni bez wypadu"
  for (const ev of events) {
    const evSlots = slots.filter((s) => s.event_id === ev.id);
    const evVotes = votes.filter((v) => v.event_id === ev.id);
    const status = getEventStatus(ev, evSlots, evVotes, memberIds);
    const link = `${url.origin}/event/${ev.id}`;
    const head = { id: ev.id, title: ev.title, emoji: ev.emoji, location: ev.location, url: link };

    if (status.settled) {
      const slot = evSlots.find((s) => s.id === status.slotId);
      if (!slot) continue;
      if (slotEndMs(slot) < nowMs) {
        lastPlayedMs = Math.max(lastPlayedMs, slotEndMs(slot)); // już było
        continue;
      }
      upcoming.push({
        ...head,
        starts_at: slot.starts_at,
        ends_at: slot.ends_at,
        all_day: slot.all_day,
        days: daysUntil(slot.starts_at, now),
        going: new Set(evVotes.filter((v) => v.slot_id === slot.id && v.availability === 'yes').map((v) => v.user_id)).size,
      });
      continue;
    }

    // Nieustalony: liczy się tylko, póki ma żywy termin (albo jeszcze żadnego).
    const live = evSlots.filter((s) => slotEndMs(s) >= nowMs);
    if (evSlots.length > 0 && live.length === 0) continue;
    const liveIds = new Set(live.map((s) => s.id));
    const voted = new Set(evVotes.filter((v) => v.user_id && liveIds.has(v.slot_id)).map((v) => v.user_id));
    const leading = live.find((s) => s.id === status.leadingSlotId);
    rank.set(ev.id, {
      near: live.length ? Math.min(...live.map(slotEndMs)) : Infinity,
      needsVote: !!me && !evVotes.some((v) => v.user_id === me.id),
    });
    open.push({
      ...head,
      leading_at: leading?.starts_at ?? null,
      slots: live.length,
      voted: voted.size,
      members: memberIds.length,
      ...(me && { missing: live.filter((s) => !evVotes.some((v) => v.slot_id === s.id && v.user_id === me.id)).length }),
    });
  }
  upcoming.sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at));

  // Hero = to, co główna karta dashboardu (page.tsx): najpierw wypad czekający na mój
  // głos, potem zbierający głosy, potem ustalony. Nic = „Lobby puste" z ResidentSleeperem.
  const byNear = (a: { id: string }, b: { id: string }) => rank.get(a.id)!.near - rank.get(b.id)!.near;
  const isVote = (e: { id: string }) => rank.get(e.id)!.needsVote && rank.get(e.id)!.near !== Infinity;
  const vote = open.filter(isVote).sort(byNear)[0];
  const waiting = open.filter((e) => !isVote(e)).sort(byNear)[0];
  const hero = vote ? { mode: 'vote' as const, ...vote }
    : waiting ? { mode: 'waiting' as const, ...waiting }
    : upcoming[0] ? { mode: 'locked' as const, ...upcoming[0] }
    : null;
  const empty = hero ? null : {
    title: 'Lobby puste',
    sub: 'Nikt nic nie hostuje. Będziesz tym kimś?',
    image: `${url.origin}/resident-sleeper.png`,
    days_without: lastPlayedMs ? Math.max(0, Math.floor((nowMs - lastPlayedMs) / 86_400_000)) : null,
  };

  return NextResponse.json(
    {
      updated_at: now.toISOString(),
      user: me ? me.display_name : null,
      hero,
      empty,
      next: upcoming[0] ?? null,
      upcoming: upcoming.slice(0, 5),
      open,
      ...(me && { to_vote: open.filter((e) => (e.missing ?? 0) > 0).length }),
    },
    { headers: HEADERS },
  );
}
