// Auth gate. Two identity kinds:
//   - user (browser Clerk session)
//   - machine (worker Clerk M2M token)
// No User table, no userId resolution — Cortex is single-operator and the
// Clerk dashboard restricts sign-ups so any authenticated session is the owner.
//
// Machine token verification: uses verifyToken (stable public export from
// @clerk/backend) instead of the old clerkClient.m2m.verify. The worker mints
// JWT-format M2M tokens; verifyToken decodes and validates the signature.
// With CLERK_JWT_KEY (PEM from Clerk Dashboard → API Keys → "Show JWT public
// key") set on the backend env, verification is 100% local — no Clerk API
// call. Without CLERK_JWT_KEY, the SDK falls back to a JWKS fetch from Clerk
// (cached per cold-start instance).

import { auth } from '@clerk/nextjs/server'
import { verifyToken } from '@clerk/backend'
import { headers as nextHeaders } from 'next/headers'
import { HttpError } from './http-error'

export type Identity =
  | { kind: 'user'; clerkId: string }
  | { kind: 'machine'; machineId: string; tokenId: string }

export type AllowedKind = 'user' | 'machine'

async function tryMachineAuth(): Promise<Identity | null> {
  const h = await nextHeaders()
  const authHeader = h.get('authorization') ?? h.get('Authorization')
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null

  const token = authHeader.slice('Bearer '.length).trim()
  // Reject opaque mt_ tokens here (the worker mints JWTs now). JWT format
  // is three base64url segments separated by dots.
  if (!token.includes('.')) {
    console.error('[auth] rejecting non-JWT token', {
      tokenPrefix: token.slice(0, 6),
      startsWithMt: token.startsWith('mt_'),
    })
    return null
  }

  const secretKey = process.env.CLERK_MACHINE_SECRET_KEY
  if (!secretKey) {
    console.error('[auth] CLERK_MACHINE_SECRET_KEY not set on backend')
    return null
  }
  const jwtKey = process.env.CLERK_JWT_KEY

  try {
    const claims = await verifyToken(token, {
      secretKey,
      ...(jwtKey ? { jwtKey } : {}),
    })
    // M2M JWT subject is "mch_..." (the machine id). jti is the token id.
    const p = claims as { sub?: string; jti?: string }
    if (!p.sub) {
      console.error('[auth] verifyToken returned no sub claim', { claims })
      return null
    }
    return {
      kind: 'machine',
      machineId: p.sub,
      tokenId: p.jti ?? 'unknown',
    }
  } catch (e) {
    // Temporary diagnostic logging — remove once 401 loop is resolved.
    // Logs token prefix (safe, ~12 chars) and the verification error so we
    // can tell apart: still-cached mt_ tokens, JWKS fetch failure, signature
    // mismatch, issuer mismatch, expired token, etc.
    const tokenPrefix = token.slice(0, 12)
    const tokenKind = token.startsWith('mt_') ? 'opaque' : token.includes('.') ? 'jwt' : 'unknown'
    const err = e as { name?: string; message?: string; reason?: string; status?: number }
    console.error('[auth] verifyToken failed', {
      tokenKind,
      tokenPrefix,
      hasJwtKey: !!jwtKey,
      errName: err?.name,
      errMessage: err?.message,
      errReason: err?.reason,
      errStatus: err?.status,
    })
    return null
  }
}

export async function requireAuth(allowed: AllowedKind[]): Promise<Identity> {
  const machine = await tryMachineAuth()
  if (machine) {
    if (!allowed.includes('machine')) {
      throw new HttpError(403, 'Machine token not accepted on this route')
    }
    return machine
  }

  const a = await auth()
  const clerkId = a.userId
  if (!clerkId) throw new HttpError(401, 'Unauthorized')
  if (!allowed.includes('user')) {
    throw new HttpError(403, 'User session not accepted on this route')
  }

  return { kind: 'user', clerkId }
}
