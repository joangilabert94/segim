-- Segim · Marcar una sesión como descarga
--
-- Ejecutar una vez en el SQL Editor de Supabase, ANTES de publicar la versión de la app que la
-- sube: sin esta columna, guardar las sesiones en la nube daría error. Es idempotente, y las
-- versiones anteriores de la app siguen funcionando igual (no la leen ni la pisan).

alter table public.sessions add column if not exists deload boolean not null default false;

-- Que la API vea la columna nueva sin esperar a que se refresque sola.
notify pgrst, 'reload schema';
