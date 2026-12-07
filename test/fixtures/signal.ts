// Tells the test that a fixture reached a point, as one line on the Unix socket the test listens on,
// so the test waits on that signal and needs no file watch or timer.
let socket: Promise<Bun.Socket> | undefined;
export async function signal(path: string, text: string): Promise<void> {
  socket ??= Bun.connect({ unix: path, socket: { data() {} } });
  (await socket).write(`${text}\n`);
}
