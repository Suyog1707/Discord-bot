/** Live states with the real stream and React's own scheduler. */
import { Profiler, startTransition } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { ServerRooms } from './server-rooms';

vi.mock('@/components/ui/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/components/dashboard/live-player', () => ({ LivePlayer: () => null }));

const sources: { onmessage: ((message: { data: string }) => void) | null }[] = [];
const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };

beforeAll(() => {
  // act() would flush effects between the states, hiding how they interleave.
  environment.IS_REACT_ACT_ENVIRONMENT = false;
  vi.stubGlobal(
    'EventSource',
    class {
      onmessage = null;
      constructor() {
        sources.push(this);
      }
      close = vi.fn();
    },
  );
});

afterAll(() => {
  environment.IS_REACT_ACT_ENVIRONMENT = true;
});

const deliver = (title: string) =>
  sources.at(-1)?.onmessage?.({
    data: JSON.stringify({ state: { paused: true, current: { title } } }),
  });
const settle = () => new Promise((done) => setTimeout(done, 100));

it('renders once for each state, with no state written back from an effect', async () => {
  let renders = 0;
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const rooms = [{ voiceChannelId: 'a', name: 'Room', initial: null, saved: [] }];
  startTransition(() => {
    root.render(
      <Profiler
        id="rooms"
        onRender={() => {
          renders += 1;
          // Ends a render loop, which would otherwise hang the test.
          if (renders === 100) {
            queueMicrotask(() => {
              root.unmount();
            });
          }
        }}
      >
        <ServerRooms guildId="g" rooms={rooms} />
      </Profiler>,
    );
  });
  await vi.waitFor(() => {
    expect(sources.at(-1)?.onmessage).toBeTypeOf('function');
  });
  await settle();

  renders = 0;
  for (const title of ['One', 'Two', 'Three']) {
    deliver(title);
    await settle();
  }
  expect(renders).toBe(3);

  renders = 0;
  deliver('Four');
  flushSync(() => {
    deliver('Five');
  });
  deliver('Six');
  await settle();
  expect(renders).toBeLessThanOrEqual(3);
  expect(container).toHaveTextContent('Six');
  root.unmount();
});
