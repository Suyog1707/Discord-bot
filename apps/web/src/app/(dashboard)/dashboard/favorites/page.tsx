import { Heart } from 'lucide-react';
import type { Metadata } from 'next';
import { revalidatePath } from 'next/cache';

import { requireUserOrRedirect } from '@/lib/auth/session';
import { listFavorites, removeFavorite } from '@/lib/services/favorites';
import { formatDuration } from '@/lib/utils';
import { Command, EmptyState, PageHeader } from '@/components/dashboard/page-header';
import { RemoveButton } from '@/components/dashboard/remove-button';
import { TrackRow } from '@/components/dashboard/track-row';
import { artworkFor } from '@/lib/artwork';

export const metadata: Metadata = { title: 'Favorites' };
export const dynamic = 'force-dynamic';

export default async function FavoritesPage() {
  const user = await requireUserOrRedirect('/dashboard/favorites');
  const favorites = await listFavorites(user.id);

  async function remove(formData: FormData) {
    'use server';
    const actor = await requireUserOrRedirect('/dashboard/favorites');
    const favoriteId = formData.get('favoriteId');
    if (typeof favoriteId === 'string' && favoriteId !== '') {
      await removeFavorite(actor.id, favoriteId);
    }
    revalidatePath('/dashboard/favorites');
  }

  return (
    <div className="flex flex-col gap-7">
      <PageHeader
        title="Favorites"
        description={
          <>
            Tracks you saved with <Command>/favorite add</Command>. Queue them all in Discord with{' '}
            <Command>/favorite play</Command>.
          </>
        }
      />

      {favorites.length === 0 ? (
        <EmptyState icon={Heart} title="Nothing saved yet">
          While a track is playing, run <Command>/favorite add</Command> in Discord to keep it here.
        </EmptyState>
      ) : (
        <section className="flex flex-col gap-3">
          <p className="text-muted-foreground">
            {String(favorites.length)} saved track{favorites.length === 1 ? '' : 's'}
          </p>
          <ol className="-mx-2">
            {favorites.map((favorite, index) => (
              <TrackRow
                key={favorite.id}
                lead={index + 1}
                title={favorite.title}
                author={favorite.author}
                uri={favorite.uri}
                cover={artworkFor(favorite)}
                meta={formatDuration(favorite.durationMs)}
                action={
                  <form action={remove}>
                    <input type="hidden" name="favoriteId" value={favorite.id} />
                    <RemoveButton title={favorite.title} />
                  </form>
                }
              />
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}
