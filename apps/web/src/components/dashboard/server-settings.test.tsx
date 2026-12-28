import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ActionResult } from '@/lib/action-result';
import type { ServerDetail, UpdateGuildSettingsInput } from '@/lib/services/guilds';

import { ServerSettings } from './server-settings';

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('@/components/ui/toast', () => ({ toast: toasts }));

const DJ = '111111111111111111';
const GONE = '222222222222222222';
const ROLE = '333333333333333333';

const base: ServerDetail['settings'] = {
  defaultVolume: 60,
  djRoleId: null,
  djUserIds: [],
  announceNowPlaying: false,
  leaveOnEmptyAfter: 90,
  musicChannelId: null,
  stayConnected: false,
  autoplayEnabled: false,
};

const json = (body: unknown) => ({ json: () => Promise.resolve(body) }) as unknown as Response;
const ok = (data: unknown) => Promise.resolve(json({ success: true, data }));
const fail = (message: string) =>
  Promise.resolve(json({ success: false, error: { code: 'X', message } }));

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const save = vi.fn<(changes: UpdateGuildSettingsInput) => Promise<ActionResult>>();
let roles: () => Promise<Response>;
let search: (url: string) => Promise<Response>;
let djs: () => Promise<Response>;

beforeAll(() => {
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.scrollIntoView = () => undefined;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    },
  );
});

beforeEach(() => {
  roles = () => ok([{ id: ROLE, name: 'DJs', color: null }]);
  search = () => ok([{ id: DJ, name: 'Ada', avatar: null }]);
  djs = () => ok([]);
  fetchMock.mockImplementation((url) => {
    if (url.includes('/roles')) return roles();
    return url.endsWith('/djs') ? djs() : search(url);
  });
  save.mockResolvedValue({ status: 'success', message: 'Settings saved' });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  fetchMock.mockReset();
  save.mockReset();
  toasts.success.mockReset();
  toasts.error.mockReset();
});

function view(
  settings: Partial<ServerDetail['settings']> = {},
  djUsers: ServerDetail['djUsers'] = [],
) {
  return render(
    <ServerSettings
      guildId="g"
      settings={{ ...base, ...settings }}
      djUsers={djUsers}
      save={save}
    />,
  );
}

const volume = () => screen.getByRole('slider', { name: 'Default volume' });
const move = (value: number) => fireEvent.change(volume(), { target: { value: String(value) } });
const minutes = () => screen.getByRole('spinbutton', { name: 'Auto-leave after' });
const saveButton = () => screen.getByRole('button', { name: 'Save settings' });
const submit = () =>
  act(async () => {
    fireEvent.click(saveButton());
    await Promise.resolve();
  });
const role = () => screen.getByRole('combobox', { name: 'DJ role' });
const ready = () =>
  waitFor(() => {
    expect(role()).toBeEnabled();
  });

describe('saving', () => {
  it('sends only what changed and clears the draft', async () => {
    view();
    await ready();
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true');
    move(70);
    await submit();
    expect(save.mock.calls).toEqual([[{ defaultVolume: 70 }]]);
    expect(toasts.success).toHaveBeenCalledWith('Settings saved');
    expect(volume()).toHaveValue('70');
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true');
  });

  it('keeps the draft when saving fails', async () => {
    save.mockRejectedValue(new Error('boom'));
    view();
    await ready();
    move(70);
    await submit();
    expect(toasts.error).toHaveBeenCalled();
    expect(volume()).toHaveValue('70');
    expect(saveButton()).toHaveAttribute('aria-disabled', 'false');
  });

  it('discards the draft', async () => {
    view();
    await ready();
    move(70);
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(volume()).toHaveValue('60');
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true');
  });

  it('keeps edits made while a save runs, even back to the old value', async () => {
    let finish: (result: ActionResult) => void = () => undefined;
    save.mockImplementationOnce(
      () =>
        new Promise<ActionResult>((resolve) => {
          finish = resolve;
        }),
    );
    view();
    await ready();
    move(70);
    await submit();
    move(60);
    fireEvent.change(minutes(), { target: { value: '5' } });
    await act(async () => {
      finish({ status: 'success', message: 'Settings saved' });
      await Promise.resolve();
    });
    expect(volume()).toHaveValue('60');
    await submit();
    expect(save.mock.calls[1]).toEqual([{ defaultVolume: 60, leaveOnEmptyAfter: 300 }]);
  });
});

describe('volume above the dashboard limit', () => {
  it('is shown as 100 with a note and not sent while untouched', async () => {
    view({ defaultVolume: 150 });
    await ready();
    expect(volume()).toHaveValue('100');
    expect(screen.getByText(/Saved at 150% from Discord/)).toBeInTheDocument();
    fireEvent.change(minutes(), { target: { value: '5' } });
    await submit();
    expect(save.mock.calls).toEqual([[{ leaveOnEmptyAfter: 300 }]]);
  });

  it('is sent as 100 once the slider was moved, even back to 100', async () => {
    view({ defaultVolume: 150 });
    await ready();
    move(90);
    move(100);
    await submit();
    expect(save.mock.calls).toEqual([[{ defaultVolume: 100 }]]);
  });
});

describe('auto-leave', () => {
  it('shows exact minutes and leaves them alone', async () => {
    view();
    await ready();
    expect(minutes()).toHaveValue(1.5);
    move(70);
    await submit();
    expect(save.mock.calls).toEqual([[{ defaultVolume: 70 }]]);
  });

  it('rounds to two decimals without counting that as an edit', async () => {
    view({ leaveOnEmptyAfter: 100 });
    await ready();
    expect(minutes()).toHaveValue(1.67);
    fireEvent.change(minutes(), { target: { value: '2' } });
    fireEvent.change(minutes(), { target: { value: '1.67' } });
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true');
  });
});

describe('auto-leave as typed', () => {
  const type = (value: string) => fireEvent.change(minutes(), { target: { value } });
  // Enter submits the form without blurring the field.
  const enter = () =>
    act(async () => {
      fireEvent.submit(minutes().closest('form')!);
      await Promise.resolve();
    });

  it('clamps on Enter, and shows what it sends', async () => {
    view();
    await ready();
    type('90');
    await enter();
    expect(save.mock.calls).toEqual([[{ leaveOnEmptyAfter: 3600 }]]);
    expect(minutes()).toHaveValue(60);
  });

  it('saves nothing for a blank field, until the next edit or Discard', async () => {
    view();
    await ready();
    move(70);
    type('5');
    type('');
    await submit();
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Enter 1 to 60 minutes.');
    expect(minutes()).toHaveAttribute('aria-invalid', 'true');
    type('4');
    expect(screen.queryByText('Enter 1 to 60 minutes.')).not.toBeInTheDocument();
    type('');
    await submit();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.queryByText('Enter 1 to 60 minutes.')).not.toBeInTheDocument();
    expect(minutes()).toHaveValue(1.5);
  });

  it('answers for a field cleared straight away', async () => {
    view();
    await ready();
    type('');
    await submit();
    expect(screen.getByRole('alert')).toHaveTextContent('Enter 1 to 60 minutes.');
  });
});

describe('focus', () => {
  const focusAndClick = (element: HTMLElement) => {
    element.focus();
    fireEvent.click(element);
  };

  it('stays on Save while saving and afterwards', async () => {
    view();
    await ready();
    move(70);
    await act(async () => {
      focusAndClick(saveButton());
      await Promise.resolve();
    });
    expect(saveButton()).toBeEnabled();
    expect(saveButton()).toHaveFocus();
  });

  it('moves to the next chip, the previous one, then "Add member"', async () => {
    const ids = [DJ, GONE, ROLE];
    view(
      { djUserIds: ids },
      ids.map((id, index) => ({ id, name: `Person ${String(index)}`, avatar: null })),
    );
    await ready();
    const remove = (index: number) =>
      screen.getByRole('button', { name: `Remove Person ${String(index)}` });
    focusAndClick(remove(1));
    expect(remove(2)).toHaveFocus();
    focusAndClick(remove(2));
    expect(remove(0)).toHaveFocus();
    focusAndClick(remove(0));
    expect(screen.getByRole('button', { name: 'Add member' })).toHaveFocus();
  });

  it('keeps "Try again" while retrying, then goes to the role choice', async () => {
    roles = () => fail('No roles.');
    view();
    const retry = await screen.findByRole('button', { name: 'Try again' });
    roles = () => fail('Still no roles.');
    focusAndClick(retry);
    expect(retry).toHaveFocus();
    expect(await screen.findByText('Still no roles.')).toBeInTheDocument();
    expect(retry).toHaveFocus();
    roles = () => ok([]);
    fireEvent.click(retry);
    await ready();
    expect(role()).toHaveFocus();
  });
});

describe('DJ role', () => {
  it('keeps the saved role while loading and after a failure, and can retry', async () => {
    roles = () => fail('Role and member names are not available right now.');
    view({ djRoleId: ROLE });
    expect(role()).toBeDisabled();
    expect(role()).toHaveTextContent(`Saved role (${ROLE})`);
    expect(await screen.findByRole('alert')).toHaveTextContent('not available');
    expect(role()).toHaveTextContent(`Saved role (${ROLE})`);
    roles = () => ok([{ id: ROLE, name: 'DJs', color: null }]);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(role()).toHaveTextContent('DJs');
    });
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true');
  });

  it('shows a role missing from the list and sends null for everyone', async () => {
    view({ djRoleId: GONE });
    await ready();
    expect(role()).toHaveTextContent(`Unavailable role (${GONE})`);
    fireEvent.keyDown(role(), { key: 'Enter' });
    fireEvent.keyDown(screen.getByRole('option', { name: 'Everyone' }), { key: 'Enter' });
    await submit();
    expect(save.mock.calls).toEqual([[{ djRoleId: null }]]);
  });
});

describe('DJ members', () => {
  const open = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Add member' }));
    return screen.getByRole('combobox', { name: 'Search members' });
  };
  const type = (box: HTMLElement, value: string) => fireEvent.change(box, { target: { value } });
  const wait = (ms = 250) => act(() => vi.advanceTimersByTimeAsync(ms));

  it('shows the person icon when a saved picture no longer exists', async () => {
    const avatar = 'https://cdn.discordapp.com/avatars/1/old.png';
    const { container } = view({ djUserIds: [DJ] }, [{ id: DJ, name: 'Ada', avatar }]);
    await ready();
    const picture = container.querySelector('img');
    if (picture === null) throw new Error('the picture is missing');
    fireEvent.error(picture);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('Ada')).toBeInTheDocument();
  });

  it('keeps an unknown saved member until removed', async () => {
    view({ djUserIds: [GONE] }, [{ id: GONE, name: null, avatar: null }]);
    await ready();
    expect(screen.getByText('Unknown member')).toBeInTheDocument();
    expect(screen.getByText(GONE)).toBeInTheDocument();
    move(70);
    await submit();
    expect(save.mock.calls).toEqual([[{ defaultVolume: 70 }]]);
    fireEvent.click(screen.getByRole('button', { name: `Remove Unknown member ${GONE}` }));
    await submit();
    expect(save.mock.calls[1]).toEqual([{ djUserIds: [] }]);
  });

  it('searches after a pause, adds with the keyboard and keeps the name after saving', async () => {
    view();
    await ready();
    vi.useFakeTimers();
    const box = open();
    expect(screen.getByText('Type a name to search.')).toBeInTheDocument();
    type(box, 'a');
    type(box, 'ad');
    expect(screen.getByText('Searching…')).toBeInTheDocument();
    await wait();
    const searches = fetchMock.mock.calls.filter(([url]) => url.includes('/members'));
    expect(searches.map(([url]) => url)).toEqual(['/api/server/g/members?q=ad']);
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    expect(box).toHaveAttribute('aria-activedescendant', screen.getByRole('option').id);
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByRole('option')).toHaveTextContent('Added');
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(screen.queryByRole('combobox', { name: 'Search members' })).not.toBeInTheDocument();
    await submit();
    expect(save.mock.calls).toEqual([[{ djUserIds: [DJ] }]]);
    expect(screen.getByRole('button', { name: 'Remove Ada' })).toBeInTheDocument();
  });

  it('scrolls the option the arrow keys reach into view', async () => {
    search = () =>
      ok([
        { id: DJ, name: 'Ada', avatar: null },
        { id: GONE, name: 'Bea', avatar: null },
      ]);
    view();
    await ready();
    vi.useFakeTimers();
    const box = open();
    type(box, 'a');
    await wait();
    const second = screen.getAllByRole('option')[1]!;
    const scroll = vi.fn();
    second.scrollIntoView = scroll;
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest' });
  });

  it('aborts and ignores an older search', async () => {
    const answers = new Map<string, (response: Response) => void>();
    search = (url) =>
      new Promise<Response>((resolve) => {
        answers.set(url.slice(url.indexOf('=') + 1), resolve);
      });
    view();
    await ready();
    vi.useFakeTimers();
    const box = open();
    type(box, 'old');
    await wait();
    const signal = fetchMock.mock.calls.at(-1)?.[1]?.signal;
    type(box, 'new');
    expect(signal?.aborted).toBe(true);
    await wait();
    await act(async () => {
      answers.get('new')?.(await ok([{ id: DJ, name: 'Newer', avatar: null }]));
      answers.get('old')?.(await ok([{ id: GONE, name: 'Older', avatar: null }]));
    });
    expect(screen.getByRole('option')).toHaveTextContent('Newer');
    expect(screen.queryByText('Older')).not.toBeInTheDocument();
  });

  it('says when nothing matches and offers a retry after an error', async () => {
    search = () => fail('Slow down.');
    view();
    await ready();
    vi.useFakeTimers();
    const box = open();
    type(box, 'x');
    await wait();
    expect(screen.getByRole('alert')).toHaveTextContent('Slow down.');
    search = () => ok([]);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await wait();
    expect(screen.getByText('No member matches.')).toBeInTheDocument();
  });

  const many = (count: number) =>
    Array.from({ length: count }, (_, index) => String(10n ** 17n + BigInt(index)));
  const addButton = () => screen.getByRole('button', { name: 'Add member' });

  it('stops at 50 members', async () => {
    view({ djUserIds: many(50) });
    await ready();
    expect(addButton()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(addButton());
    expect(screen.queryByRole('combobox', { name: 'Search members' })).not.toBeInTheDocument();
  });

  it('keeps focus on "Add member" after the 50th is added', async () => {
    view({ djUserIds: many(49) });
    await ready();
    vi.useFakeTimers();
    addButton().focus();
    const box = open();
    type(box, 'ad');
    await wait();
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(addButton()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.keyDown(box, { key: 'Escape' });
    await wait(0);
    expect(addButton()).toHaveFocus();
  });
});

describe('saved DJs our database cannot name', () => {
  const unnamed = (id: string) => ({ id, name: null, avatar: null });
  const lookups = () => fetchMock.mock.calls.filter(([url]) => url.endsWith('/djs'));
  const found = (id: string) => ({ id, status: 'member', name: 'Looked', avatar: null });

  it('asks nothing when every saved DJ has a name', async () => {
    view({ djUserIds: [DJ] }, [{ id: DJ, name: 'Ada', avatar: null }]);
    await ready();
    expect(lookups()).toHaveLength(0);
  });

  it('asks once, shows the answers and changes nothing else', async () => {
    djs = () => ok([found(DJ), { id: GONE, status: 'left' }, { id: ROLE, status: 'unknown' }]);
    const ids = [DJ, GONE, ROLE];
    view({ djUserIds: ids }, ids.map(unnamed));
    expect(await screen.findByRole('button', { name: 'Remove Looked' })).toBeInTheDocument();
    await ready();
    expect(lookups()).toHaveLength(1);
    expect(lookups()[0]?.[0]).toBe('/api/server/g/djs');
    expect(screen.getByText('Not in this server')).toBeInTheDocument();
    expect(screen.getByText(GONE)).toBeInTheDocument();
    expect(screen.getByText('Unknown member')).toBeInTheDocument();
    expect(document.body).toHaveFocus();
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true');
    move(70);
    await submit();
    // Somebody who left is still a saved DJ.
    expect(save.mock.calls).toEqual([[{ defaultVolume: 70 }]]);
    expect(screen.getByText('Not in this server')).toBeInTheDocument();
  });

  it('asks again when the unnamed saved ids change, and keeps earlier answers', async () => {
    djs = () => ok([found(DJ)]);
    view({ djUserIds: [DJ, GONE] }, [unnamed(DJ), unnamed(GONE)]);
    await screen.findByRole('button', { name: 'Remove Looked' });
    djs = () => fail('Slow down.');
    fireEvent.click(screen.getByRole('button', { name: `Remove Unknown member ${GONE}` }));
    expect(lookups()).toHaveLength(1);
    await submit();
    expect(save.mock.calls).toEqual([[{ djUserIds: [DJ] }]]);
    expect(lookups()).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Remove Looked' })).toBeInTheDocument();
  });

  it('leaves the chip as it was, silently, when the request fails', async () => {
    djs = () => fail('Role and member names are not available right now.');
    view({ djUserIds: [GONE] }, [unnamed(GONE)]);
    await ready();
    expect(lookups()).toHaveLength(1);
    expect(screen.getByText('Unknown member')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it('keeps a searched name through a save, and a Discard before adding again', async () => {
    djs = () => ok([{ id: DJ, status: 'left' }]);
    const screenView = view();
    await ready();
    vi.useFakeTimers();
    const add = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add member' }));
      const box = screen.getByRole('combobox', { name: 'Search members' });
      fireEvent.change(box, { target: { value: 'ad' } });
      await act(() => vi.advanceTimersByTimeAsync(250));
      fireEvent.keyDown(box, { key: 'Enter' });
      fireEvent.keyDown(box, { key: 'Escape' });
    };
    await add();
    await submit();
    // The page comes back from the server without a name for the new DJ.
    screenView.rerender(
      <ServerSettings
        guildId="g"
        settings={{ ...base, djUserIds: [DJ] }}
        djUsers={[unnamed(DJ)]}
        save={save}
      />,
    );
    expect(screen.getByRole('button', { name: 'Remove Ada' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Ada' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.getByRole('button', { name: 'Remove Ada' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Ada' }));
    await add();
    expect(screen.getByRole('button', { name: 'Remove Ada' })).toBeInTheDocument();
    expect(lookups()).toHaveLength(0);
  });
});

describe('switches', () => {
  it('saves only its own field at once', async () => {
    view();
    await ready();
    move(70);
    await act(async () => {
      fireEvent.click(screen.getByRole('switch', { name: '24/7 mode' }));
      await Promise.resolve();
    });
    expect(save.mock.calls).toEqual([[{ stayConnected: true }]]);
    expect(volume()).toHaveValue('70');
  });
});
