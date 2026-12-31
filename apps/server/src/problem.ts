import type { ProblemDetails, ProblemValidationError } from '@detektive/schema';
import type { Context, TypedResponse } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { ZodError } from 'zod';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';
export const PROBLEM_BASE_URI = 'https://detektive.dev/problems';

export interface ProblemInput<S extends ContentfulStatusCode = ContentfulStatusCode> {
  status: S;
  slug: string;
  title: string;
  detail?: string;
  errors?: ProblemValidationError[];
}

export function formatZodErrors(error: ZodError): ProblemValidationError[] {
  return error.issues.slice(0, 100).map((issue) => ({
    path: issue.path.length > 0 ? issue.path.map(String).join('.') : '$',
    message: issue.message.slice(0, 500),
    code: issue.code.slice(0, 64),
  }));
}

export function problemResponse<S extends ContentfulStatusCode>(
  c: Context,
  input: ProblemInput<S>,
): Response & TypedResponse<ProblemDetails, S, 'json'> {
  const body: ProblemDetails = {
    type: `${PROBLEM_BASE_URI}/${input.slug}`,
    title: input.title,
    status: input.status,
    ...(input.detail !== undefined ? { detail: input.detail } : {}),
    instance: new URL(c.req.url).pathname,
    ...(input.errors !== undefined && input.errors.length > 0 ? { errors: input.errors } : {}),
  };

  return c.json(body, input.status, {
    'Content-Type': PROBLEM_CONTENT_TYPE,
  });
}
