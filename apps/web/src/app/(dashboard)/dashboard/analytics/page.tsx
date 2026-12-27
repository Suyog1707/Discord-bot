import { BarChart3 } from 'lucide-react';
import type { Metadata } from 'next';

import { PageHeader } from '@/components/dashboard/page-header';
import { PlaysChart, ShowActiveTab } from '@/components/dashboard/plays-chart';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/empty-state';
import { TabLink, TabNav } from '@/components/ui/tabs';
import { TrackRow } from '@/components/ui/track-row';
import { data } from '@/lib/data';
import { loadPage } from '@/lib/load-page';
import type { GuildAnalytics } from '@/lib/services/analytics';

export const metadata: Metadata = { title: 'Analytics' };
export const dynamic = 'force-dynamic';

const PERIODS = [7, 30, 90] as const;

function listeningTime(ms: number): string {
  const total = Math.floor(ms / 60_000);
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  if (hours === 0) return `${String(minutes)} min`;
  return minutes === 0 ? `${String(hours)} h` : `${String(hours)} h ${String(minutes)} min`;
}

function analyticsHref(guild: string | null, days: number): string {
  const query = new URLSearchParams(guild === null ? {} : { guild });
  query.set('days', String(days));
  return `/dashboard/analytics?${query.toString()}`;
}

function Activity({ analytics }: { analytics: GuildAnalytics }) {
  return (
    <>
      <dl className="flex flex-wrap gap-x-14 gap-y-5">
        {[
          ['total plays', String(analytics.totalPlays)],
          ['listening time', listeningTime(analytics.listeningMs)],
          ['skip rate', `${(analytics.skipRate * 100).toFixed(0)}%`],
        ].map(([label, value]) => (
          <div key={label} className="flex flex-col-reverse">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="text-4xl font-semibold tracking-tight">{value}</dd>
          </div>
        ))}
      </dl>

      <section className="flex min-w-0 flex-col gap-3">
        <h2 className="text-lg font-semibold tracking-tight">Plays per day</h2>
        <PlaysChart days={analytics.daily} />
      </section>

      <div className="grid grid-cols-1 gap-10 xl:grid-cols-2">
        <section className="flex min-w-0 flex-col gap-3">
          <h2 className="text-lg font-semibold tracking-tight">Top tracks</h2>
          {analytics.topTracks.length === 0 ? (
            <p className="text-muted-foreground">No plays in this period</p>
          ) : (
            <ol className="-mx-2">
              {analytics.topTracks.map((track, index) => (
                <TrackRow
                  // Grouped by these three, so the identifier alone can repeat.
                  key={JSON.stringify([track.identifier, track.title, track.author])}
                  lead={index + 1}
                  title={track.title}
                  author={track.author}
                  cover={track.artworkUrl}
                  meta={<span>{`${String(track.plays)} play${track.plays === 1 ? '' : 's'}`}</span>}
                />
              ))}
            </ol>
          )}
        </section>

        <section className="flex min-w-0 flex-col gap-3">
          <h2 className="text-lg font-semibold tracking-tight">Recent plays</h2>
          {analytics.recentPlays.length === 0 ? (
            <p className="text-muted-foreground">No plays in this period</p>
          ) : (
            <ul className="-mx-2">
              {analytics.recentPlays.map((play) => (
                <TrackRow
                  key={play.id}
                  title={play.title}
                  author={play.author}
                  uri={play.uri}
                  cover={play.artworkUrl}
                  meta={play.skipped ? <Badge variant="outline">Skipped</Badge> : undefined}
                  date={play.playedAt}
                />
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}

export default async function AnalyticsPage({
  searchParams,
}: {
  searchParams: Promise<{ guild?: string | string[]; days?: string | string[] }>;
}) {
  const params = await searchParams;
  const guild = typeof params.guild === 'string' && params.guild !== '' ? params.guild : null;
  const asked = PERIODS.find((period) => String(period) === params.days) ?? 30;

  const { servers, selectedId, days, analytics } = await loadPage('/dashboard/analytics', () =>
    data('getAnalyticsPage', { ...(guild === null ? {} : { guild }), days: asked }),
  );

  return (
    <div className="flex flex-col gap-8">
      <PageHeader
        title="Analytics"
        description={`Listening activity over the last ${String(days)} days.`}
      />

      {servers.length === 0 ? (
        <EmptyState icon={BarChart3} title="No activity to show">
          Analytics appear once the bot is active in a server you manage.
        </EmptyState>
      ) : (
        <>
          <div className="flex min-w-0 flex-col gap-3">
            <ShowActiveTab tab={selectedId}>
              {/* Wraps with a mouse, which cannot drag a row whose scrollbar is hidden. */}
              <TabNav label="Server" className="sm:flex-wrap">
                {servers.map((server) => (
                  <TabLink
                    key={server.discordId}
                    href={analyticsHref(server.discordId, days)}
                    active={server.discordId === selectedId}
                    scroll={false}
                    className="max-w-56"
                  >
                    <span className="truncate">{server.name}</span>
                  </TabLink>
                ))}
              </TabNav>
            </ShowActiveTab>
            <TabNav label="Period">
              {PERIODS.map((period) => (
                <TabLink
                  key={period}
                  href={analyticsHref(selectedId, period)}
                  active={period === days}
                  scroll={false}
                >
                  {`${String(period)} days`}
                </TabLink>
              ))}
            </TabNav>
          </div>

          {analytics === null ? (
            <EmptyState icon={BarChart3} title="Activity unavailable">
              This server&apos;s activity can&apos;t be shown.
            </EmptyState>
          ) : (
            <Activity analytics={analytics} />
          )}
        </>
      )}
    </div>
  );
}
