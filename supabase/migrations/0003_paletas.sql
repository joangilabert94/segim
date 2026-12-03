-- Segim · Guardar en los ajustes las paletas de color
--
-- Ejecutar una vez en el SQL Editor de Supabase, ANTES de publicar la versión de la app que las
-- sube: sin estas columnas, guardar los ajustes daría error. Es idempotente, y las versiones
-- anteriores de la app siguen funcionando igual (no las leen ni las pisan).
--
-- Sin valor (null) = ningún dispositivo las ha subido todavía. Sin check a propósito: los ids los
-- valida la app al leer, y así añadir una paleta no exige otra migración.

alter table public.settings add column if not exists light_palette text;
alter table public.settings add column if not exists dark_palette text;

-- Que la API vea las columnas nuevas sin esperar a que se refresque sola.
notify pgrst, 'reload schema';
