import { randomUUID } from 'node:crypto';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { z } from 'zod';
import { db } from '@/db';
import { activities, attachments, requestComments, techRequests, user, workItems } from '@/db/schema';
import { attachmentBucket, storageClient } from '@/lib/storage';
import { ATTACHMENT_ACCEPT, MAX_ATTACHMENT_BYTES, attachmentType, previewKind } from '@/lib/attachments';
import { assertSameOrigin, requireSession } from '@/server/authz';
import { visibleRequest } from '@/server/request-access';
import { AppError, errorResponse } from '@/server/errors';
import type { Attachment, Member } from '@/lib/types';
import { can, leadsWork } from '@/lib/permissions';

export const runtime = 'nodejs';

/** What a file is attached to: one ticket or bug, or one request. */
type Target = { kind: 'item'; id: string } | { kind: 'request'; id: string };

function readTarget(values: { itemId?: unknown; requestId?: unknown }): Target {
  const itemId = typeof values.itemId === 'string' && values.itemId ? values.itemId : null;
  const requestId = typeof values.requestId === 'string' && values.requestId ? values.requestId : null;
  if (!!itemId === !!requestId) throw new AppError('Choose one ticket, bug, or request for this file.');
  return itemId ? { kind: 'item', id: z.uuid().parse(itemId) } : { kind: 'request', id: z.uuid().parse(requestId) };
}

/**
 * Checks this person may see the target. The tech lead sees every ticket and bug, a developer their own.
 * Requests follow the request rules: the tech lead and project managers see all, a requester their own and their team's,
 * and a developer the request behind their own work.
 */
async function authorize(member: Member, target: Target) {
  if (target.kind === 'request') { await visibleRequest(db, member, target.id); return; }
  if (!can(member, 'work.manage') && !can(member, 'work.own')) throw new AppError('This ticket or bug is not available.', 404);
  const [item] = await db.select({ id: workItems.id }).from(workItems)
    .where(and(eq(workItems.id, target.id), leadsWork(member) ? undefined : eq(workItems.assigneeId, member.id)));
  if (!item) throw new AppError('This ticket or bug is not available.', 404);
}

/** A download name for the Content-Disposition header: an ASCII fallback, and the full name encoded for browsers that read it. */
function disposition(kind: 'attachment' | 'inline', name: string) {
  const fallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

async function list(member: Member, target: Target): Promise<{ attachments: Attachment[] }> {
  const uploader = alias(user, 'uploader');
  const rows = await db.select({ file: attachments, uploaderName: uploader.name }).from(attachments)
    .innerJoin(uploader, eq(uploader.id, attachments.uploadedById))
    .where(and(target.kind === 'item' ? eq(attachments.itemId, target.id) : eq(attachments.requestId, target.id), eq(attachments.draft, false), isNull(attachments.commentId)))
    .orderBy(desc(attachments.createdAt));
  if (!rows.length) return { attachments: [] };
  const s3 = storageClient();
  return {
    attachments: await Promise.all(rows.map(async ({ file, uploaderName }) => {
      const download = getSignedUrl(s3, new GetObjectCommand({ Bucket: attachmentBucket(), Key: file.objectKey, ResponseContentDisposition: disposition('attachment', file.name) }), { expiresIn: 300 });
      // Images, PDFs, videos, and text show in the viewer. Text is served as plain text, so a file never runs as a page.
      const preview = previewKind(file.name, file.mimeType);
      const view = preview ? getSignedUrl(s3, new GetObjectCommand({ Bucket: attachmentBucket(), Key: file.objectKey, ResponseContentDisposition: disposition('inline', file.name), ResponseContentType: preview === 'text' ? 'text/plain; charset=utf-8' : file.mimeType }), { expiresIn: 300 }) : null;
      return {
        id: file.id, name: file.name, size: file.size, mimeType: file.mimeType, createdAt: file.createdAt.toISOString(),
        uploadedById: file.uploadedById, uploadedByName: uploaderName, canDelete: file.uploadedById === member.id || leadsWork(member),
        url: await download, viewUrl: view ? await view : null,
      };
    })),
  };
}

const noStore = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const member = await requireSession(request.headers);
    if (params.has('id')) {
      const { file, target } = await authorizedFile(member, z.uuid().parse(params.get('id')));
      if (file.draft || !file.commentId || target.kind !== 'request') throw new AppError('This file was not found.', 404);
      const url = await getSignedUrl(storageClient(), new GetObjectCommand({
        Bucket: attachmentBucket(), Key: file.objectKey, ResponseContentDisposition: disposition('attachment', file.name),
      }), { expiresIn: 300 });
      return new Response(null, { status: 302, headers: { ...noStore, Location: url } });
    }
    const target = readTarget({ itemId: params.get('itemId'), requestId: params.get('requestId') });
    await authorize(member, target);
    return Response.json(await list(member, target), { headers: noStore });
  } catch (error) { return errorResponse(error); }
}

async function authorizedFile(member: Member, id: string) {
  const [row] = await db.select({ file: attachments, internal: requestComments.internal }).from(attachments)
    .leftJoin(requestComments, eq(requestComments.id, attachments.commentId)).where(eq(attachments.id, id));
  if (!row || (row.internal && member.role === 'requester') || (row.file.draft && row.file.uploadedById !== member.id)) {
    throw new AppError('This file was not found.', 404);
  }
  const file = row.file;
  const target: Target = file.itemId ? { kind: 'item', id: file.itemId } : { kind: 'request', id: file.requestId! };
  await authorize(member, target);
  return { file, target };
}

function objectKey(target: Target, attachmentId: string, draftOwner?: string) {
  if (draftOwner) return `tech-requests/${target.id}/messages/${encodeURIComponent(draftOwner)}/${attachmentId}`;
  return `${target.kind === 'item' ? 'work-items' : 'tech-requests'}/${target.id}/${attachmentId}`;
}

/** Lists a stored file on its ticket, bug, or request, with a history step. The file is removed again if that fails. */
async function record(member: Member, target: Target, file: { attachmentId: string; key: string; name: string; mimeType: string; size: number }, draft = false) {
  try {
    await db.transaction(async (tx) => {
      // The request may have been withdrawn while the file uploaded. Its row is locked, so the file cannot outlive it.
      if (target.kind === 'request') {
        const [still] = await tx.select({ id: techRequests.id }).from(techRequests).where(eq(techRequests.id, target.id)).for('share');
        if (!still) throw new AppError('This request was not found.', 404);
      }
      const inserted = await tx.insert(attachments).values({
        id: file.attachmentId, ...(target.kind === 'item' ? { itemId: target.id } : { requestId: target.id }),
        uploadedById: member.id, name: file.name, mimeType: file.mimeType, size: file.size, objectKey: file.key, draft,
      }).onConflictDoNothing().returning({ id: attachments.id });
      if (!inserted.length || draft) return;
      await tx.insert(activities).values({ entityId: target.id, actorId: member.id, action: 'attachment.added', payload: { name: file.name, size: file.size, attachmentId: file.attachmentId } });
      if (target.kind === 'request') await tx.update(techRequests).set({ updatedAt: new Date() }).where(eq(techRequests.id, target.id));
    });
  } catch (error) {
    await storageClient().send(new DeleteObjectCommand({ Bucket: attachmentBucket(), Key: file.key })).catch(() => {});
    throw error;
  }
}

const fileName = (name: string) => name.trim().slice(0, 240) || 'file';
const tooLarge = () => new AppError('Each file can be up to 10 MB.', 413);
const refused = () => new AppError(`This kind of file cannot be attached. Use ${ATTACHMENT_ACCEPT.label}.`);
const targetFields = { itemId: z.string().optional(), requestId: z.string().optional(), draft: z.boolean().optional() };
/**
 * A file goes straight from the browser to the private bucket, so its size is not limited by the hosting's request limit.
 * `start` checks who may attach what and returns a link that accepts one upload for ten minutes. `finish` checks that the
 * file arrived, checks its size and type again, and lists it.
 */
const directUpload = z.discriminatedUnion('step', [
  z.object({ step: z.literal('start'), ...targetFields, name: z.string().min(1).max(500), size: z.number().int().min(0), type: z.string().max(200) }).strict(),
  z.object({ step: z.literal('finish'), ...targetFields, attachmentId: z.uuid(), name: z.string().min(1).max(500) }).strict(),
]);

async function uploadDirect(member: Member, request: Request) {
  const body = directUpload.parse(await request.json());
  const target = readTarget(body);
  await authorize(member, target);
  if (body.draft && target.kind !== 'request') throw new AppError('Choose a request for this message.');
  const draftOwner = body.draft ? member.id : undefined;
  const s3 = storageClient();
  if (body.step === 'start') {
    if (body.size === 0) throw new AppError('Choose a file to attach.');
    if (body.size > MAX_ATTACHMENT_BYTES) throw tooLarge();
    const type = attachmentType(body.name, body.type);
    if (!type) throw refused();
    const attachmentId = randomUUID();
    const uploadUrl = await getSignedUrl(s3, new PutObjectCommand({ Bucket: attachmentBucket(), Key: objectKey(target, attachmentId, draftOwner), ContentType: type.mimeType }), { expiresIn: 600 });
    return Response.json({ attachmentId, uploadUrl, contentType: type.mimeType }, { headers: noStore });
  }
  const key = objectKey(target, body.attachmentId, draftOwner);
  const stored = await s3.send(new HeadObjectCommand({ Bucket: attachmentBucket(), Key: key })).catch(() => null);
  if (!stored) throw new AppError('The file did not finish uploading. Try again.', 409);
  const size = stored.ContentLength ?? 0;
  const type = attachmentType(body.name, stored.ContentType ?? '');
  // The link fixed the type, but not the size. Anything that breaks the rules is removed again.
  if (size === 0 || size > MAX_ATTACHMENT_BYTES || !type) {
    await s3.send(new DeleteObjectCommand({ Bucket: attachmentBucket(), Key: key })).catch(() => {});
    throw size > MAX_ATTACHMENT_BYTES ? tooLarge() : size === 0 ? new AppError('Choose a file to attach.') : refused();
  }
  const [already] = await db.select({ id: attachments.id }).from(attachments).where(eq(attachments.id, body.attachmentId));
  if (!already) await record(member, target, { attachmentId: body.attachmentId, key, name: fileName(body.name), mimeType: type.mimeType, size }, body.draft);
  return Response.json(body.draft ? { attachmentId: body.attachmentId } : await list(member, target), { status: 201, headers: noStore });
}

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const member = await requireSession(request.headers);
    if ((request.headers.get('content-type') ?? '').includes('application/json')) return await uploadDirect(member, request);
    // The older way: the file comes through the app. Hosting limits it to a few megabytes, so pages use it only as a fallback.
    if (Number(request.headers.get('content-length') ?? 0) > MAX_ATTACHMENT_BYTES + 1024 * 1024) throw tooLarge();
    const form = await request.formData();
    const target = readTarget({ itemId: form.get('itemId'), requestId: form.get('requestId') });
    await authorize(member, target);
    const draft = form.get('draft') === 'true';
    if (draft && target.kind !== 'request') throw new AppError('Choose a request for this message.');
    const file = form.get('file');
    if (!(file instanceof File) || file.size === 0) throw new AppError('Choose a file to attach.');
    if (file.size > MAX_ATTACHMENT_BYTES) throw tooLarge();
    const type = attachmentType(file.name, file.type);
    if (!type) throw refused();
    const attachmentId = randomUUID();
    const key = objectKey(target, attachmentId, draft ? member.id : undefined);
    await storageClient().send(new PutObjectCommand({ Bucket: attachmentBucket(), Key: key, Body: Buffer.from(await file.arrayBuffer()), ContentType: type.mimeType, ContentDisposition: 'attachment' }));
    await record(member, target, { attachmentId, key, name: fileName(file.name), mimeType: type.mimeType, size: file.size }, draft);
    return Response.json(draft ? { attachmentId } : await list(member, target), { status: 201, headers: noStore });
  } catch (error) { return errorResponse(error); }
}

/** Removes a file. The person who added it can remove it, and so can the tech lead or an admin. */
export async function DELETE(request: Request) {
  try {
    assertSameOrigin(request);
    const member = await requireSession(request.headers);
    const params = new URL(request.url).searchParams;
    const { file, target } = await authorizedFile(member, z.uuid().parse(params.get('id')));
    const draft = params.has('draft');
    if (file.draft !== draft || file.commentId) throw new AppError('This file was not found.', 404);
    if (file.uploadedById !== member.id && !leadsWork(member)) throw new AppError('You can remove only the files you added.', 403);
    await db.transaction(async (tx) => {
      const removed = await tx.delete(attachments).where(and(eq(attachments.id, file.id), eq(attachments.draft, draft), isNull(attachments.commentId))).returning({ id: attachments.id });
      if (!removed.length) throw new AppError('This file was already removed.', 404);
      if (!draft) await tx.insert(activities).values({ entityId: target.id, actorId: member.id, action: 'attachment.removed', payload: { name: file.name, attachmentId: file.id } });
    });
    await storageClient().send(new DeleteObjectCommand({ Bucket: attachmentBucket(), Key: file.objectKey })).catch(() => {});
    if (draft) return new Response(null, { status: 204, headers: noStore });
    return Response.json(await list(member, target), { headers: noStore });
  } catch (error) { return errorResponse(error); }
}
