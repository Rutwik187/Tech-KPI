import { describe, expect, it } from 'vitest';
import { attachmentProblem, attachmentType, DOWNLOAD_MIME_TYPE, fileSize, MAX_ATTACHMENT_BYTES, previewKind, storedAttachmentType } from '../attachments';

describe('attachment rules', () => {
  it('accepts images, documents, sheets, slides, videos, and text by their extension', () => {
    expect(attachmentType('screen.PNG', 'image/png')?.kind).toBe('image');
    expect(attachmentType('brief.docx', '')?.mimeType).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(attachmentType('stock.xlsx', 'application/octet-stream')?.kind).toBe('sheet');
    expect(attachmentType('orders.csv', 'application/vnd.ms-excel')?.mimeType).toBe('text/csv');
    expect(attachmentType('recording.mov', 'video/quicktime')?.viewable).toBe(true);
    expect(attachmentType('server.log', '')?.mimeType).toBe('text/plain');
  });

  it('accepts every format and uses download-only typing when the format cannot be previewed safely', () => {
    for (const [name, mimeType] of [
      ['page.html', 'text/html'], ['logo.svg', 'image/svg+xml'], ['data.zip', 'application/zip'],
      ['README', 'text/plain'], ['photo.png', 'text/html'], ['file.constructor', ''],
    ]) {
      const rule = attachmentType(name, mimeType);
      expect(rule.mimeType).toBe(DOWNLOAD_MIME_TYPE);
      expect(rule.viewable).toBe(false);
      expect(attachmentProblem({ name, size: 10 })).toBeNull();
    }
  });

  it('explains a refused file before it is sent', () => {
    expect(attachmentProblem({ name: 'big.pdf', size: MAX_ATTACHMENT_BYTES + 1 })).toContain('up to 10 MB');
    expect(attachmentProblem({ name: 'empty.txt', size: 0 })).toContain('empty');
    expect(attachmentProblem({ name: 'ok.pdf', size: 10 })).toBeNull();
    expect(fileSize(2_516_582)).toBe('2.4 MB');
  });
});

describe('file previews', () => {
  it('previews images, PDFs, videos, and text, and downloads everything else', () => {
    expect(previewKind('screen.png', 'image/png')).toBe('image');
    expect(previewKind('brief.pdf', 'application/pdf')).toBe('pdf');
    expect(previewKind('demo.mp4', 'video/mp4')).toBe('video');
    expect(previewKind('server.log', 'text/plain')).toBe('text');
    expect(previewKind('orders.csv', 'text/csv')).toBe('text');
    expect(previewKind('photo.heic', 'image/heic')).toBeNull();
    expect(previewKind('plan.docx', '')).toBeNull();
    expect(previewKind('page.html', 'text/html')).toBeNull();
    expect(previewKind('logo.svg', 'image/svg+xml')).toBeNull();
    expect(storedAttachmentType('renamed.pdf', DOWNLOAD_MIME_TYPE).mimeType).toBe(DOWNLOAD_MIME_TYPE);
    expect(previewKind('renamed.pdf', DOWNLOAD_MIME_TYPE)).toBeNull();
  });

  it('reads CSV cells with commas, quotes, and line breaks inside quotes', async () => {
    const { parseCsv } = await import('@/components/workspace/attachments');
    expect(parseCsv('name,note\r\n"Rao, A","said ""hi""\nthen left"\nB,plain')).toEqual([['name', 'note'], ['Rao, A', 'said "hi"\nthen left'], ['B', 'plain']]);
  });
});
