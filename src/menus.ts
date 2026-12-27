import { Menu } from '@tauri-apps/api/menu';

export type MenuEntry = { text: string; action: () => void } | 'separator';

/** Native macOS context menu at the mouse position. */
export async function showMenu(entries: MenuEntry[]): Promise<void> {
  const menu = await Menu.new({
    items: entries.map((entry) => (entry === 'separator' ? { item: 'Separator' as const } : entry)),
  });
  await menu.popup();
}
