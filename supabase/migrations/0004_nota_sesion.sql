-- Segim · Nota general de la sesión
--
-- Añade `sessions.note` (texto opcional). Es idempotente: se puede ejecutar más de una vez.

alter table public.sessions add column if not exists note text;
