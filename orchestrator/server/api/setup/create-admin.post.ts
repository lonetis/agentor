defineRouteMeta({
  openAPI: {
    tags: ['Setup'],
    summary: 'Create initial admin',
    description: 'Creates the first admin user. Only works when no users exist.',
    operationId: 'createInitialAdmin',
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['email', 'password', 'name'],
            properties: {
              email: { type: 'string' },
              password: { type: 'string' },
              name: { type: 'string' },
              username: { type: 'string', description: 'Lower case, 2-31 characters, starting with a letter (letters, digits, - and _). Defaults to the email local part.' },
            },
          },
        },
      },
    },
    responses: {
      201: {
        description: 'Admin user created',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                email: { type: 'string' },
                name: { type: 'string' },
                username: { type: 'string' },
                role: { type: 'string' },
              },
            },
          },
        },
      },
      400: { description: 'Validation error' },
      409: { description: 'Setup already completed' },
    },
  },
});

import { hasAnyUsers, useAuth, setUserRoleDirect } from '../../utils/auth';
import { requestedUsername } from '../../utils/username';

export default defineEventHandler(async (event) => {
  const auth = useAuth();

  if (hasAnyUsers()) {
    throw createError({ statusCode: 409, statusMessage: 'Setup already completed' });
  }

  const body = await readBody<{ email?: string; password?: string; name?: string; username?: unknown }>(event);
  const email = (body?.email || '').trim().toLowerCase();
  const password = body?.password || '';
  const name = (body?.name || '').trim();

  if (!email || !email.includes('@')) {
    throw createError({ statusCode: 400, statusMessage: 'Valid email required' });
  }
  if (!password || password.length < 8) {
    throw createError({ statusCode: 400, statusMessage: 'Password must be at least 8 characters' });
  }
  if (!name) {
    throw createError({ statusCode: 400, statusMessage: 'Name required' });
  }
  const handle = requestedUsername(body?.username, email);
  if ('problem' in handle) {
    throw createError({ statusCode: 400, statusMessage: handle.problem });
  }

  // Public sign-up is disabled (auth.ts), so the first admin is created like
  // admins create users: through the admin plugin's create-user, server-side
  // (no session needed). The setup page signs in right after.
  const result = await auth.api.createUser({
    body: { email, password, name, role: 'admin', data: { username: handle.username } },
  });
  const userId = result?.user?.id as string | undefined;
  if (!userId) {
    throw createError({ statusCode: 500, statusMessage: 'Failed to create admin user' });
  }
  // Belt and braces: the role must be admin whatever the plugin defaults to.
  setUserRoleDirect(userId, 'admin');

  setResponseStatus(event, 201);
  return {
    id: userId,
    email,
    name,
    username: handle.username,
    role: 'admin',
  };
});
