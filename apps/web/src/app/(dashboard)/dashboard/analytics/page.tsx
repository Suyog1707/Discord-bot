import { isAppError } from '@discord-music/shared';
import { BarChart3 } from 'lucide-react';
import type { Metadata } from 'next';
import { AppLink } from '@/components/navigation/app-link';

import { requireUserOrRedirect, withDiscordLink } from '@/lib/auth/session';
import { getGuildAnalytics } from '@/lib/services/analytics';
import { listServers } from '@/lib/services/guilds';
import { Cover } from '@/components/cover';
import { EmptyState, PageHeader } from '@/components/dashboard/page-header';
import { TrackRow } from '@/components/dashboard/track-row';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

export const metadata: Metadata = { title: 'Analytics' };
export const dynamic = 'force-dynamic';

export default async function AnalyticsPage({
  searchParams,
}: {
  searchParams: Promise<{ guild?: string }>;
}) {
  const user = await requireUserOrRedirect('/dashboard/analytics');
  const { guild: selectedGuildId } = await searchParams;

  const servers = (
    await withDiscordLink('/dashboard/analytics', () => listServers(user.id))
  ).filter((server) => server.botPresent);
  const selected = servers.find((server) => server.discordId === selectedGuildId) ?? servers[0];

  let analytics = null;
  if (selected !== undefined) {
    try {
      analytics = await getGuildAnalytics(user.id, selected.discordId);
    } catch (error) {
      // Guild became unmanageable between listing and querying: show empty state.
      if (!isAppError(error)) throw error;
    }
  }

  const mostPlays = analytics?.topTracks[0]?.plays ?? 1;

  return (
    <div className="flex flex-col gap-8">
      <PageHeader title="Analytics" description="Listening activity over the last 30 days." />

      {servers.length === 0 ? (
        <EmptyState icon={BarChart3} title="No activity to show">
          Analytics appear once the bot is active in a server you manage.
        </EmptyState>
      ) : (
        <>
          <nav aria-label="Server" className="flex flex-wrap gap-2">
            {servers.map((server) => {
              const active = server.discordId === selected?.discordId;
              return (
                <Button
                  key={server.discordId}
                  size="sm"
                  variant={active ? 'default' : 'secondary'}
                  className="max-w-full"
                  asChild
                >
                  <AppLink
                    href={`/dashboard/analytics?guild=${server.discordId}`}
                    aria-current={active ? 'page' : undefined}
                  >
                    <span className="truncate">{server.name}</span>
                  </AppLink>
                </Button>
              );
            })}
          </nav>

          {analytics !== null && (
            <>
              <dl className="flex flex-wrap gap-x-14 gap-y-5">
                {[
                  ['total plays', String(analytics.totalPlays)],
                  ['top tracks charted', String(analytics.uniqueTracks)],
                  ['skip rate', `${(analytics.skipRate * 100).toFixed(0)}%`],
                ].map(([label, value]) => (
                  <div key={label} className="flex flex-col-reverse">
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="text-4xl font-semibold tabular-nums tracking-tight">{value}</dd>
                  </div>
                ))}
              </dl>

              <div className="grid grid-cols-1 gap-10 lg:grid-cols-2">
                <section className="flex min-w-0 flex-col gap-4">
                  <h2 className="text-lg font-semibold tracking-tight">Top tracks</h2>
                  {analytics.topTracks.length === 0 ? (
                    <p className="text-muted-foreground">No plays recorded yet.</p>
                  ) : (
                    <ol className="flex flex-col gap-3">
                      {analytics.topTracks.map((track) => (
                        <li key={track.identifier} className="flex items-center gap-3">
                          <Cover url={track.artworkUrl} />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-medium">{track.title}</span>
                            <span className="text-muted-foreground block truncate text-sm">
                              {track.author}
                            </span>
                            <span
                              aria-hidden
                              className="bg-song mt-1.5 block h-1 rounded-full"
                              style={{ width: `${String((track.plays / mostPlays) * 100)}%` }}
                            />
                          </span>
                          <span className="text-muted-foreground w-20 shrink-0 text-right text-sm tabular-nums">
                            {String(track.plays)} play{track.plays === 1 ? '' : 's'}
                          </span>
                        </li>
                      ))}
                    </ol>
                  )}
                </section>

                <section className="flex min-w-0 flex-col gap-4">
                  <h2 className="text-lg font-semibold tracking-tight">Recent plays</h2>
                  {analytics.recentPlays.length === 0 ? (
                    <p className="text-muted-foreground">Nothing played recently.</p>
                  ) : (
                    <ul className="-mx-2">
                      {analytics.recentPlays.map((play) => (
                        <TrackRow
                          key={play.id}
                          title={play.title}
                          author={play.author}
                          uri={play.uri}
                          cover={play.artworkUrl}
                          meta={
                            <>
                              {play.skipped && <Badge variant="outline">Skipped</Badge>}
                              <span>
                                {play.playedAt.toLocaleString(undefined, {
                                  day: 'numeric',
                                  month: 'short',
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })}
                              </span>
                            </>
                          }
                        />
                      ))}
                    </ul>
                  )}
                </section>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
