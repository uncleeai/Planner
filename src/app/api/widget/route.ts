import { NextResponse } from 'next/server';
import { getEventStatus, slotEndMs, type EventRow, type Slot, type Vote } from '@/lib/types';

// Dane dla widgetu na ekran główny (widget w aplikacji Claude). Widgety Claude nie
// przyjmują tokenów, więc endpoint jest PUBLICZNY i oddaje minimum: jedną kartę jak
// główna na dashboardzie (emoji, nazwa, stan, dni, liczby) albo „Lobby puste". Bez
// miejsca, imion i listy wypadów. GET /api/widget[?user=<id konta>] — `user` (samo id,
// nie imię) włącza stan „czeka na Twój głos". Bazę czytamy kluczem secret (`sb_secret_…`,
// Vercel: SUPABASE_SECRET_KEY), tylko po stronie serwera i tylko nagłówkiem `apikey`.
export const dynamic = 'force-dynamic';

const HEADERS = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=60' };
const TZ = 'Europe/Warsaw';
const DAY = 86_400_000;

// Ile dni (kalendarzowych, czas polski) zostało do daty — 0 = dziś.
function daysUntil(iso: string, now: Date) {
  const day = (d: Date) => Date.parse(d.toLocaleDateString('en-CA', { timeZone: TZ }));
  return Math.round((day(new Date(iso)) - day(now)) / DAY);
}

export async function GET(req: Request) {
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!base || !key) {
    return NextResponse.json({ error: 'Widget nie jest skonfigurowany.' }, { status: 503, headers: HEADERS });
  }
  const url = new URL(req.url);

  const get = async <T,>(path: string): Promise<T[]> => {
    const res = await fetch(`${base}/rest/v1/${path}`, { headers: { apikey: key }, cache: 'no-store' });
    if (!res.ok) throw new Error(`${path.split('?')[0]}: ${res.status}`);
    return res.json();
  };

  let events: EventRow[], slots: Slot[], votes: Vote[], members: { id: string }[];
  try {
    [events, slots, votes, members] = await Promise.all([
      get<EventRow>('events?select=id,title,emoji,confirmed_slot_id,confirmed_at'),
      get<Slot>('slots?select=id,event_id,starts_at,ends_at,all_day'),
      get<Vote>('votes?select=event_id,slot_id,user_id,availability,created_at'),
      get<{ id: string }>('profiles?select=id'),
    ]);
  } catch {
    return NextResponse.json({ error: 'Baza nie odpowiada.' }, { status: 502, headers: HEADERS });
  }

  const memberIds = members.map((p) => p.id);
  const user = url.searchParams.get('user') ?? '';
  const me = memberIds.includes(user) ? user : null;
  const now = new Date();
  const nowMs = now.getTime();

  // Kandydaci na kartę — kolejność jak „hero" w page.tsx: czeka na mój głos → zbiera
  // głosy → ustalony; w klasie najbliższy termin.
  type Card = { cls: number; near: number; card: Record<string, unknown> };
  const cards: Card[] = [];
  let lastPlayedMs = 0; // koniec ostatniego odbytego wypadu — „dni bez wypadu"

  for (const ev of events) {
    const evSlots = slots.filter((s) => s.event_id === ev.id);
    const evVotes = votes.filter((v) => v.event_id === ev.id);
    const status = getEventStatus(ev, evSlots, evVotes, memberIds);
    const head = { emoji: ev.emoji, title: ev.title, url: `${url.origin}/event/${ev.id}` };

    if (status.settled) {
      const slot = evSlots.find((s) => s.id === status.slotId);
      if (!slot) continue;
      const end = slotEndMs(slot);
      if (end < nowMs) { lastPlayedMs = Math.max(lastPlayedMs, end); continue; }
      const going = new Set(evVotes.filter((v) => v.slot_id === slot.id && v.availability === 'yes').map((v) => v.user_id)).size;
      cards.push({ cls: 2, near: end, card: { mode: 'locked', ...head, starts_at: slot.starts_at, all_day: slot.all_day, days: daysUntil(slot.starts_at, now), going } });
      continue;
    }

    const live = evSlots.filter((s) => slotEndMs(s) >= nowMs);
    if (evSlots.length > 0 && live.length === 0) continue; // terminy odpadły
    const liveIds = new Set(live.map((s) => s.id));
    const voted = new Set(evVotes.filter((v) => v.user_id && liveIds.has(v.slot_id)).map((v) => v.user_id)).size;
    const near = live.length ? Math.min(...live.map(slotEndMs)) : Infinity;
    const needsMe = !!me && near !== Infinity && !evVotes.some((v) => v.user_id === me);
    const leading = live.find((s) => s.id === status.leadingSlotId) ?? null;
    cards.push({
      cls: needsMe ? 0 : 1,
      near,
      card: { mode: needsMe ? 'vote' : 'waiting', ...head, leading_at: leading?.starts_at ?? null, voted, members: memberIds.length },
    });
  }

  cards.sort((a, b) => a.cls - b.cls || a.near - b.near);
  const hero = cards[0]?.card ?? null;
  const empty = hero ? null : {
    title: 'Lobby puste',
    sub: 'Nikt nic nie hostuje. Będziesz tym kimś?',
    image: `${url.origin}/resident-sleeper.png`,
    days_without: lastPlayedMs ? Math.max(0, Math.floor((nowMs - lastPlayedMs) / DAY)) : null,
  };

  return NextResponse.json({ updated_at: now.toISOString(), hero, empty }, { headers: HEADERS });
}
