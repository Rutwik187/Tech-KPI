import { afterEach, describe, expect, it, vi } from 'vitest';
import { uploadFiles } from '../attachments';

afterEach(() => vi.unstubAllGlobals());

describe('request attachment upload', () => {
  it.each([false, true])('uploads and confirms the file with a list callback set to %s', async (updateList) => {
    const requestId = '4d1c8bd2-a582-43a7-9de5-17aa2d6780c5';
    const file = new File(['requirement details'], 'requirement.txt', { type: 'text/plain' });
    const uploadUrl = 'https://storage.example/upload';
    const attachmentId = '861c9a4a-c34b-4688-a755-75db3abd14f2';
    const attachments = [{ id: attachmentId }];
    const fetchUpload = vi.fn()
      .mockResolvedValueOnce(Response.json({ attachmentId, uploadUrl, contentType: file.type }))
      .mockResolvedValueOnce(Response.json({ attachments }));
    const put = vi.fn();
    const onEach = vi.fn();
    vi.stubGlobal('fetch', fetchUpload);
    vi.stubGlobal('XMLHttpRequest', class {
      status = 200;
      upload = {};
      onload?: () => void;
      open = vi.fn();
      setRequestHeader = vi.fn();
      send(body: File) {
        put(body);
        this.onload?.();
      }
    });

    expect(await uploadFiles({ requestId }, [file], updateList ? onEach : undefined)).toBe(1);
    expect(fetchUpload.mock.calls.map(([, options]) => JSON.parse(options.body))).toEqual([
      { requestId, step: 'start', name: file.name, size: file.size, type: file.type },
      { requestId, step: 'finish', attachmentId, name: file.name },
    ]);
    expect(put).toHaveBeenCalledExactlyOnceWith(file);
    if (updateList) expect(onEach).toHaveBeenCalledExactlyOnceWith(attachments, file);
  });
});
