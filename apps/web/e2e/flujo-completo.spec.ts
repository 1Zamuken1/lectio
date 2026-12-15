import { expect, test, type APIRequestContext } from '@playwright/test';
import { buildEpub } from '../../../packages/epub-pipeline/test/helpers/build-epub.js';
import { API_URL, PASSWORD, serverProgress, signIn } from './helpers.js';

/**
 * El recorrido de una cuenta nueva, de punta a punta: entrar, subir un EPUB, leerlo,
 * generar el audio de un capítulo, escucharlo y retomar en otro dispositivo donde iba.
 * Con TTS_PROVIDER=silent en la API, el audio es silencio de la duración del texto.
 */

const TITLE = 'El faro de las pruebas';
const FIRST = 'El farero subió la escalera';
const SECOND = 'La tormenta llegó de noche';

function bookEpub(): Promise<Buffer> {
  return buildEpub({
    metadata: { title: TITLE, creators: ['Ana Autora'], language: 'es' },
    chapters: [
      {
        id: 'cap1',
        title: 'La escalera',
        body: `<h1>La escalera</h1><p>${FIRST} como cada tarde. ${'Las olas golpeaban las rocas y el viento silbaba entre las ventanas. '.repeat(25)}</p>`,
      },
      {
        id: 'cap2',
        title: 'La tormenta',
        body: `<h1>La tormenta</h1><p>${SECOND} y nadie la esperaba. ${'La luz giraba sobre el mar sin descanso. '.repeat(25)}</p>`,
      },
    ],
  });
}

/** Los libros de la cuenta, según la API. */
async function ownBooks(
  request: APIRequestContext,
  token: string,
): Promise<Array<{ id: string; title: string | null; status: string }>> {
  const response = await request.get(`${API_URL}/api/v1/books`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(response.ok()).toBe(true);
  return (await response.json()) as Array<{ id: string; title: string | null; status: string }>;
}

test('cuenta nueva: sube un libro, lo lee, lo escucha y lo retoma en otro dispositivo', async ({
  page,
  request,
  browser,
}) => {
  test.slow();
  await page.goto('/biblioteca');
  const { email, token } = await signIn(page, request);
  await page.goto('/estudio');

  // Subir: el estudio vacío ofrece el primer libro y abre el selector de archivos.
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Añade tu primer libro' }).click();
  await (
    await chooser
  ).setFiles({
    name: 'faro.epub',
    mimeType: 'application/epub+zip',
    buffer: await bookEpub(),
  });

  // El worker lo procesa y aparece en la estantería.
  await expect
    .poll(async () => (await ownBooks(request, token)).find((b) => b.title === TITLE)?.status, {
      timeout: 30_000,
    })
    .toBe('ready');
  const book = (await ownBooks(request, token)).find((b) => b.title === TITLE)!;

  // Leer: el primer capítulo narrativo, con su texto.
  await page.goto(`/leer/${book.id}`);
  await expect(page.getByText(FIRST, { exact: false }).first()).toBeVisible();

  // Escuchar: generar con la voz por defecto y reproducir.
  const player = page.getByRole('region', { name: 'Reproductor' });
  await player.getByRole('button', { name: /^Generar con / }).click();
  const play = player.getByRole('button', { name: 'Reproducir' });
  await expect(play).toBeEnabled({ timeout: 30_000 });
  await play.click();
  await expect(player.getByRole('button', { name: 'Pausar' })).toBeVisible();
  // La barra de posición avanza mientras suena (en milisegundos).
  const position = player.getByRole('slider', { name: 'Posición en el capítulo' });
  await expect.poll(async () => Number(await position.inputValue())).toBeGreaterThan(0);
  await player.getByRole('button', { name: 'Pausar' }).click();

  // Pasar al segundo capítulo: la posición llega al servidor.
  await page.goto(`/leer/${book.id}`);
  await expect(page.getByText(FIRST, { exact: false }).first()).toBeVisible();
  // En el celular el índice va plegado tras su botón; en escritorio está a la vista.
  const toggle = page.getByRole('button', { name: 'Mostrar índice' });
  if (await toggle.isVisible()) await toggle.click();
  await page
    .getByRole('navigation', { name: 'Índice del libro' })
    .getByRole('button', { name: /La tormenta/ })
    .click();
  await expect(page.getByText(SECOND, { exact: false }).first()).toBeVisible();
  const chapters = (await (
    await request.get(`${API_URL}/api/v1/books/${book.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
  ).json()) as { chapters: Array<{ id: string; title: string | null }> };
  const second = chapters.chapters.find((c) => c.title === 'La tormenta')!;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect
    .poll(async () => (await serverProgress(request, token, book.id)).chapterId, {
      timeout: 20_000,
    })
    .toBe(second.id);

  // Otro dispositivo: un navegador nuevo, la misma cuenta, abre donde iba.
  const other = await browser.newContext();
  const phone = await other.newPage();
  await phone.goto('/biblioteca');
  await phone.getByRole('button', { name: 'Entrar' }).click();
  await phone.locator('.scroll-form input[name="email"]').fill(email);
  await phone.locator('.scroll-form input[name="password"]').fill(PASSWORD);
  await phone.locator('.scroll-form button[type="submit"]').click();
  await expect(phone.getByRole('button', { name: 'Salir' })).toBeVisible();
  await phone.goto(`/leer/${book.id}`);
  await expect(phone.getByText(SECOND, { exact: false }).first()).toBeVisible();
  await other.close();
});
