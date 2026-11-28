'use server';

/**
 * @file admin/src/controllers/projects.controller.ts
 * @description [CONTROLLER] Business logic for managing portfolio case studies and project records.
 */

import { db } from '@/models/db';
import { revalidatePath } from 'next/cache';
import { isSupabaseConfigured, createClient as createSupabaseClient } from '@/models/supabase';
import { AdminProject, AdminProjectInput, AdminActionResponse } from '@/models/types';
import { Prisma } from '@prisma/client';
import { requireAdminUser } from './auth.controller';
import { triggerClientRevalidation } from '@/lib/revalidate-client';

export interface GetProjectsParams {
  search?: string;
  status?: string;
  page?: number;
  limit?: number;
}

/**
 * Retrieves portfolio projects with filtering.
 */
export async function getProjects({
  search = '',
  status = 'all',
  page = 1,
  limit = 50,
}: GetProjectsParams = {}): Promise<{ data: AdminProject[]; total: number; error?: string }> {
  try {
    await requireAdminUser();
    const offset = (page - 1) * limit;

    // 1. Primary: Direct PostgreSQL via Prisma ORM
    try {
      const where: Prisma.PortfolioProjectWhereInput = {};
      if (status !== 'all') {
        where.published = status === 'published';
      }
      if (search.trim()) {
        where.OR = [
          { title: { contains: search, mode: 'insensitive' } },
          { slug: { contains: search, mode: 'insensitive' } },
          { description: { contains: search, mode: 'insensitive' } },
        ];
      }

      const [total, records] = await Promise.all([
        db.portfolioProject.count({ where }),
        db.portfolioProject.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip: offset,
          take: limit,
        }),
      ]);

      const mapped: AdminProject[] = records.map((p) => ({
        id: p.id,
        title: p.title,
        slug: p.slug,
        client: 'Direct Partner',
        industry: 'Software & Cloud',
        short_description: p.description,
        description: p.content,
        status: p.published ? 'published' : 'draft',
        featured: false,
        technologies: p.tags,
        created_at: p.createdAt.toISOString(),
        updated_at: p.updatedAt.toISOString(),
      }));

      return { data: mapped, total };
    } catch (prismaErr) {
      console.warn('[Admin Projects Prisma Notice - Falling back]:', (prismaErr as Error)?.message || prismaErr);
    }

    // 2. Secondary: Supabase client
    if (isSupabaseConfigured()) {
      const supabase = await createSupabaseClient();
      let query = supabase.from('portfolio_project').select('*', { count: 'exact' }).order('created_at', { ascending: false });

      if (status !== 'all') {
        query = query.eq('published', status === 'published');
      }

      if (search.trim()) {
        query = query.or(`title.ilike.%${search}%,description.ilike.%${search}%,slug.ilike.%${search}%`);
      }

      const { data, count, error } = await query.range(offset, offset + limit - 1);
      if (!error && data) {
        interface SupabaseProjectRow {
          id: string;
          title: string;
          slug: string;
          description?: string;
          content?: string;
          tags?: string[];
          published?: boolean;
          created_at?: string;
          updated_at?: string;
        }

        const mapped: AdminProject[] = (data as unknown as SupabaseProjectRow[]).map((p) => ({
          id: p.id,
          title: p.title,
          slug: p.slug,
          client: 'Direct Partner',
          industry: 'Software & Cloud',
          short_description: p.description || '',
          description: p.content || '',
          status: p.published ? 'published' : 'draft',
          featured: false,
          technologies: p.tags || [],
          created_at: p.created_at || new Date().toISOString(),
          updated_at: p.updated_at || new Date().toISOString(),
        }));

        return { data: mapped, total: count || 0 };
      }
    }

    return { data: [], total: 0 };
  } catch (error) {
    console.error('[Get Projects Controller Error]:', error);
    return { data: [], total: 0, error: 'Failed to fetch projects' };
  }
}

/**
 * Creates a new portfolio project.
 */
export async function createProject(data: AdminProjectInput): Promise<AdminActionResponse<AdminProject>> {
  try {
    await requireAdminUser();
    try {
      const created = await db.portfolioProject.create({
        data: {
          title: data.title,
          slug: data.slug,
          description: data.short_description || data.title,
          content: data.description || data.short_description || data.title,
          tags: data.technologies || [],
          published: data.status === 'published',
        },
      });

      revalidatePath('/projects');
      revalidatePath('/dashboard');
      await triggerClientRevalidation(
        ['/', '/work', '/work/case-studies', ...(created.slug ? [`/work/case-studies/${created.slug}`] : [])],
        ['portfolio-projects', 'public-case-studies']
      );

      return {
        success: true,
        data: {
          id: created.id,
          title: created.title,
          slug: created.slug,
          short_description: created.description,
          description: created.content,
          status: created.published ? 'published' : 'draft',
          featured: data.featured,
          technologies: created.tags,
        },
      };
    } catch (prismaErr) {
      if (!isSupabaseConfigured()) throw prismaErr;
      console.warn('[Create Project Prisma Notice - Falling back]:', (prismaErr as Error)?.message || prismaErr);
    }

    const supabase = await createSupabaseClient();
    const { data: created, error } = await supabase
      .from('portfolio_project')
      .insert({
        title: data.title,
        slug: data.slug,
        client: data.client,
        industry: data.industry,
        short_description: data.short_description,
        description: data.description,
        status: data.status,
        featured: data.featured,
        metric: data.metric,
        metric_label: data.metric_label,
        services: data.services,
        technologies: data.technologies,
      })
      .select()
      .single();

    if (error) throw error;
    revalidatePath('/projects');
    revalidatePath('/dashboard');

    return { success: true, data: created as AdminProject };
  } catch (error) {
    console.error('[Create Project Error]:', (error as Error)?.message || error);
    return { success: false, error: 'Failed to create project' };
  }
}

/**
 * Updates an existing portfolio project.
 */
export async function updateProject(
  id: string,
  data: Partial<AdminProjectInput>
): Promise<AdminActionResponse> {
  try {
    await requireAdminUser();
    try {
      const updateData: Prisma.PortfolioProjectUpdateInput = {};
      if (data.title) updateData.title = data.title;
      if (data.slug) updateData.slug = data.slug;
      if (data.short_description || data.description) {
        updateData.description = (data.short_description || data.description) ?? '';
        updateData.content = (data.description || data.short_description) ?? '';
      }
      if (data.technologies) updateData.tags = data.technologies;
      if (data.status) updateData.published = data.status === 'published';

      await db.portfolioProject.update({
        where: { id },
        data: updateData,
      });

      revalidatePath('/projects');
      revalidatePath('/dashboard');
      await triggerClientRevalidation(
        ['/', '/work', '/work/case-studies'],
        ['portfolio-projects', 'public-case-studies']
      );
      return { success: true };
    } catch (prismaErr) {
      if (!isSupabaseConfigured()) throw prismaErr;
      console.warn('[Update Project Prisma Notice - Falling back]:', (prismaErr as Error)?.message || prismaErr);
    }

    const supabase = await createSupabaseClient();
    const { error } = await supabase
      .from('portfolio_project')
      .update({
        ...data,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id);

    if (error) throw error;
    revalidatePath('/projects');
    revalidatePath('/dashboard');
    await triggerClientRevalidation(
      ['/', '/work', '/work/case-studies'],
      ['portfolio-projects', 'public-case-studies']
    );
    return { success: true };
  } catch (error) {
    console.error('[Update Project Error]:', (error as Error)?.message || error);
    return { success: false, error: 'Failed to update project' };
  }
}

/**
 * Deletes a portfolio project record.
 */
export async function deleteProject(id: string): Promise<AdminActionResponse> {
  try {
    await requireAdminUser();
    try {
      await db.portfolioProject.delete({
        where: { id },
      });
      revalidatePath('/projects');
      revalidatePath('/dashboard');
      await triggerClientRevalidation(
        ['/', '/work', '/work/case-studies'],
        ['portfolio-projects', 'public-case-studies']
      );
      return { success: true };
    } catch (prismaErr) {
      if (!isSupabaseConfigured()) throw prismaErr;
      console.warn('[Delete Project Prisma Notice - Falling back]:', (prismaErr as Error)?.message || prismaErr);
    }

    const supabase = await createSupabaseClient();
    const { error } = await supabase.from('portfolio_project').delete().eq('id', id);

    if (error) throw error;
    revalidatePath('/projects');
    revalidatePath('/dashboard');
    await triggerClientRevalidation(
      ['/', '/work', '/work/case-studies'],
      ['portfolio-projects', 'public-case-studies']
    );
    return { success: true };
  } catch (error) {
    console.error('[Delete Project Error]:', (error as Error)?.message || error);
    return { success: false, error: 'Failed to delete project' };
  }
}
