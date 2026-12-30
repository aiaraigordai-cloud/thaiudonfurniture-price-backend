import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { getCachedSupabasePriceHistory, getSupabase, getCachedSupabaseProducts, CachedSupabaseProduct } from '@/lib/supabase';
import { loadProductOverrides } from '@/lib/product-store';
import { findShareLinkByToken } from '@/lib/share-store';
import { formatImageUrlToR2 } from '@/lib/r2';
import { getSalesRepContact } from '@/lib/sales-rep';
import crypto from 'node:crypto';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function GET(request: Request, { params }: { params: { token: string } }) {
  try {
    const rawToken = params.token;
    if (!rawToken) {
      return NextResponse.json({ error: 'ไม่พบรหัสลิงก์' }, { status: 400 });
    }

    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const db = getDb();

    // 1. Find link in SQLite first (including creator profile info for sales rep contact routing)
    let link = (await db.prepare(`
      SELECT 
        sl.id, sl.token_raw, sl.sharing_mode, sl.catalog_filter, sl.price_tier_id, sl.customer_name, sl.expires_at, sl.is_revoked, sl.created_by,
        p.username as creator_username, p.employee_name as creator_name
      FROM share_links sl
      LEFT JOIN profiles p ON sl.created_by = p.id
      WHERE sl.token_hash = ? OR sl.token_raw = ?
    `).get(tokenHash, rawToken)) as any;

    // 2. If not found in SQLite (e.g. serverless cold start), resolve via persistent share-store & canonical dictionary
    if (!link) {
      const persistentLink = await findShareLinkByToken(rawToken, db);
      if (persistentLink) {
        let creatorUsername = null;
        let creatorName = null;
        if (persistentLink.created_by) {
          try {
            const prof = (await db.prepare('SELECT username, employee_name FROM profiles WHERE id = ?').get(persistentLink.created_by)) as any;
            if (prof) {
              creatorUsername = prof.username;
              creatorName = prof.employee_name;
            }
          } catch {}
        }

        link = {
          id: persistentLink.id,
          token_raw: persistentLink.token_raw,
          sharing_mode: persistentLink.sharing_mode,
          catalog_filter: persistentLink.catalog_filter,
          price_tier_id: persistentLink.price_tier_id,
          customer_name: persistentLink.customer_name,
          expires_at: persistentLink.expires_at,
          is_revoked: persistentLink.is_revoked,
          created_by: persistentLink.created_by,
          creator_username: creatorUsername,
          creator_name: creatorName,
        };
      }
    }

    if (!link) {
      return NextResponse.json({ error: 'ลิงก์ไม่ถูกต้อง หรือถูกลบออกจากระบบแล้ว' }, { status: 404 });
    }

    if (link.is_revoked === 1 || link.is_revoked === true) {
      return NextResponse.json({ error: 'ลิงก์นี้ถูกยกเลิกการเข้าถึงโดยเจ้าหน้าที่แล้ว' }, { status: 410 });
    }

    // Standard full-catalog links never expire
    const isStandardCatalog =
      link.sharing_mode === 'FULL_CATALOG' &&
      link.token_raw &&
      link.token_raw.startsWith('catalog-');

    if (!isStandardCatalog && link.expires_at) {
      const expDate = new Date(link.expires_at);
      if (!isNaN(expDate.getTime()) && new Date() > expDate) {
        return NextResponse.json({ error: 'ลิงก์นี้หมดอายุการใช้งานแล้ว' }, { status: 410 });
      }
    }

    // Record share event without blocking response
    try {
      const userAgent = request.headers.get('user-agent') || '';
      const ip = request.headers.get('x-forwarded-for') || '127.0.0.1';
      const ipHash = crypto.createHash('sha256').update(ip).digest('hex').substring(0, 16);
      db.prepare(`
        INSERT INTO share_events (id, share_link_id, ip_hash, user_agent, accessed_at)
        VALUES (?, ?, ?, ?, datetime('now'))
      `).run('ev_' + crypto.randomUUID(), link.id, ipHash, userAgent);
    } catch {}

    // Fetch permitted products with LIVE PRICE for link's price_tier_id only
    let productsQuery = '';
    const queryParams: any[] = [];

    if (link.sharing_mode === 'FULL_CATALOG') {
      let catalogFilterSql = '';
      if (link.catalog_filter && link.catalog_filter !== 'all') {
        catalogFilterSql = ' AND p.catalog_type = ?';
      }

      productsQuery = `
        SELECT 
          p.id, p.sku, p.name, p.description,
          p.catalog_type, p.size_text, p.ref_image_url, p.ref_filename, p.graphic_filename, p.page_num,
          c.name as category_name, c.slug as category_slug,
          p.width, p.height, p.depth, p.color,
          p.created_at, p.updated_at,
          pp.price
        FROM products p
        LEFT JOIN categories c ON p.category_id = c.id
        LEFT JOIN product_prices pp ON p.id = pp.product_id AND pp.price_tier_id = ?
        WHERE p.status = 'Published' ${catalogFilterSql}
        ORDER BY p.page_num ASC, p.sku ASC
      `;
      queryParams.push(link.price_tier_id);
      if (link.catalog_filter && link.catalog_filter !== 'all') {
        queryParams.push(link.catalog_filter);
      }
    } else {
      productsQuery = `
        SELECT 
          p.id, p.sku, p.name, p.description,
          p.catalog_type, p.size_text, p.ref_image_url, p.ref_filename, p.graphic_filename, p.page_num,
          c.name as category_name, c.slug as category_slug,
          p.width, p.height, p.depth, p.color,
          p.created_at, p.updated_at,
          pp.price
        FROM share_link_products slp
        JOIN products p ON slp.product_id = p.id
        LEFT JOIN categories c ON p.category_id = c.id
        LEFT JOIN product_prices pp ON p.id = pp.product_id AND pp.price_tier_id = ?
        WHERE slp.share_link_id = ? AND p.status = 'Published'
        ORDER BY p.page_num ASC, p.sku ASC
      `;
      queryParams.push(link.price_tier_id, link.id);
    }

    const isNoPriceTier =
      link.price_tier_id === 'tier_noprice' ||
      (link.token_raw && link.token_raw.toLowerCase().includes('noprice')) ||
      (link.tier_code && link.tier_code === 'NO_PRICE');

    const supabaseClient = getSupabase();

    const [rawProducts, allImages, overrides, supaProducts, catRows, supaPricesRes, supaPriceHistory] = await Promise.all([
      Promise.resolve(db.prepare(productsQuery).all(...queryParams) as any[]),
      Promise.resolve(db.prepare('SELECT id, product_id, image_url FROM product_images ORDER BY display_order ASC').all() as any[]),
      loadProductOverrides().catch((e) => {
        console.warn('Customer catalog overrides overlay error:', e);
        return {} as Record<string, any>;
      }),
      getCachedSupabaseProducts().catch((e) => {
        console.warn('Supabase overlay error:', e);
        return [];
      }),
      Promise.resolve(db.prepare('SELECT id, name, slug FROM categories').all() as any[]),
      link.price_tier_id && !isNoPriceTier && supabaseClient
        ? Promise.resolve(
            supabaseClient
              .from('product_prices')
              .select('product_id, price')
              .eq('price_tier_id', link.price_tier_id)
              .limit(5000)
          ).catch(() => ({ data: null }))
        : Promise.resolve({ data: null }),
      link.price_tier_id && !isNoPriceTier
        ? getCachedSupabasePriceHistory().catch(() => [])
        : Promise.resolve([]),
    ]);

    const imagesByProductId = new Map<string, string[]>();
    const refImagesByProductId = new Map<string, string[]>();

    for (const img of allImages) {
      if (!img.product_id || !img.image_url) continue;
      const isRef =
        img.id?.startsWith('img_ref_') ||
        String(img.image_url).includes('/ref/') ||
        String(img.image_url).includes('catalogs/ref/');

      if (isRef) {
        let rList = refImagesByProductId.get(img.product_id);
        if (!rList) {
          rList = [];
          refImagesByProductId.set(img.product_id, rList);
        }
        rList.push(img.image_url);
      } else {
        let list = imagesByProductId.get(img.product_id);
        if (!list) {
          list = [];
          imagesByProductId.set(img.product_id, list);
        }
        list.push(img.image_url);
      }
    }

    // Map base products
    const products = rawProducts.map((p) => {
      const imgs = imagesByProductId.get(p.id) || [];
      let refImgs = [...(refImagesByProductId.get(p.id) || [])];
      if (p.ref_image_url && !refImgs.includes(p.ref_image_url)) {
        refImgs.unshift(p.ref_image_url);
      }

      const basePrice =
        !isNoPriceTier && p.price !== null && p.price !== undefined && Number(p.price) > 0
          ? Number(p.price)
          : null;

      return {
        id: p.id,
        sku: p.sku,
        name: p.name,
        description: p.description,
        catalogType: p.catalog_type || 'knockdown',
        category_name: p.category_name,
        category_slug: p.category_slug,
        sizeText: p.size_text,
        refImageUrl: refImgs.length > 0 ? refImgs[0] : (p.ref_image_url || null),
        refImages: refImgs,
        refFilename: p.ref_filename,
        graphicFilename: p.graphic_filename,
        pageNum: p.page_num || 1,
        width: p.width,
        height: p.height,
        depth: p.depth,
        color: p.catalog_type === 'tuulo' ? 'ตามภาพ' : p.color,
        created_at: p.created_at,
        updated_at: p.updated_at,
        images: [...imgs],
        price: basePrice,
      };
    });

    // 1. Overlay persistent product overrides FIRST, then Supabase Cloud Status SECOND
    const deletedIndices = new Set<number>();
    const appendedNewProducts: any[] = [];

    try {
      if (overrides && Object.keys(overrides).length > 0) {
        const tierCodeMap: Record<string, string> = {
          tier_sale: 'SALE_PRICE',
          tier_retail: 'RETAIL_PRICE',
          tier_vip: 'VIP_PRICE',
          tier_general: 'GENERAL_PRICE',
        };
        const currentTierCode = tierCodeMap[link.price_tier_id];

        const existingIds = new Set<string>();
        const existingSkus = new Set<string>();

        for (let i = 0; i < products.length; i++) {
          const prod = products[i] as any;
          if (prod.id) existingIds.add(prod.id);
          if (prod.sku) existingSkus.add(String(prod.sku).trim().toUpperCase());

          const skuKey = prod.sku ? prod.sku.trim().toUpperCase() : '';
          const ovr = overrides[prod.id] || (skuKey ? overrides[skuKey] : null);
          if (ovr) {
            prod.override_updated_at = ovr.updated_at || null;
            if (ovr.deleted) {
              deletedIndices.add(i);
            }
            if (ovr.sku) prod.sku = ovr.sku;
            if (ovr.name) prod.name = ovr.name;
            if (ovr.description !== undefined) prod.description = ovr.description;
            if (ovr.category_name) prod.category_name = ovr.category_name;
            if (ovr.catalog_type) prod.catalogType = ovr.catalog_type;
            if (ovr.size_text !== undefined) prod.sizeText = ovr.size_text;
            if (ovr.width !== undefined) prod.width = ovr.width;
            if (ovr.height !== undefined) prod.height = ovr.height;
            if (ovr.depth !== undefined) prod.depth = ovr.depth;
            if (ovr.color !== undefined) prod.color = ovr.color;
            if (ovr.ref_image_url !== undefined) prod.refImageUrl = ovr.ref_image_url;
            if (Array.isArray(ovr.ref_images) && ovr.ref_images.length > 0) {
              prod.refImages = ovr.ref_images;
              prod.refImageUrl = ovr.ref_images[0];
            }
            if (ovr.ref_filename !== undefined) prod.refFilename = ovr.ref_filename;
            if (Array.isArray(ovr.images) && ovr.images.length > 0) {
              prod.images = ovr.images.filter(
                (img: string) => !String(img).includes('/ref/') && !String(img).includes('catalogs/ref/')
              );
            }
            if (!isNoPriceTier && currentTierCode && ovr.prices && ovr.prices[currentTierCode] !== undefined) {
              const pVal = Number(ovr.prices[currentTierCode]);
              if (pVal > 0) {
                prod.price = pVal;
              }
            }
            if (prod.catalogType === 'tuulo') {
              prod.color = 'ตามภาพ';
            }
          }
        }

        // Append newly created products from overrides that are not in SQLite baseline
        const seenNewIds = new Set<string>();
        for (const [key, ovr] of Object.entries(overrides)) {
          if (!ovr || typeof ovr !== 'object') continue;
          if (ovr.deleted) continue;
          if (!ovr.id || !ovr.sku || !ovr.name) continue;

          const ovrSku = String(ovr.sku).trim().toUpperCase();
          if (existingIds.has(ovr.id) || existingSkus.has(ovrSku)) continue;
          if (seenNewIds.has(ovr.id)) continue;

          const effectiveFilter = link.catalog_filter || link.catalog_id;
          const ovrCatalog = ovr.catalog_type || 'knockdown';
          if (effectiveFilter && effectiveFilter !== 'all' && ovrCatalog !== effectiveFilter) continue;

          seenNewIds.add(ovr.id);

          const refImgs = Array.isArray(ovr.ref_images) ? ovr.ref_images : (ovr.ref_image_url ? [ovr.ref_image_url] : []);
          const mainImgs = Array.isArray(ovr.images)
            ? ovr.images.filter((img: string) => !String(img).includes('/ref/') && !String(img).includes('catalogs/ref/'))
            : (ovr.primary_image_url ? [ovr.primary_image_url] : []);

          let prVal = 0;
          if (!isNoPriceTier && currentTierCode && ovr.prices && ovr.prices[currentTierCode] !== undefined) {
            prVal = Number(ovr.prices[currentTierCode]) || 0;
          }

          appendedNewProducts.push({
            id: ovr.id,
            sku: ovr.sku,
            name: ovr.name,
            description: ovr.description || '',
            category_name: ovr.category_name || 'ทั่วไป',
            catalogType: ovrCatalog,
            pageNum: ovr.page_num || 999,
            price: prVal,
            sizeText: ovr.size_text || null,
            width: ovr.width || null,
            height: ovr.height || null,
            depth: ovr.depth || null,
            color: ovrCatalog === 'tuulo' ? 'ตามภาพ' : (ovr.color || null),
            created_at: ovr.created_at || ovr.updated_at || new Date().toISOString(),
            updated_at: ovr.updated_at || new Date().toISOString(),
            refImageUrl: ovr.ref_image_url || (refImgs.length > 0 ? refImgs[0] : null),
            refImages: refImgs,
            refFilename: ovr.ref_filename || null,
            primaryImageUrl: mainImgs.length > 0 ? mainImgs[0] : null,
            images: mainImgs,
          });
        }
      }
    } catch (e) {
      console.warn('Customer catalog overrides overlay error:', e);
    }

    // 2. Authoritative Supabase Cloud Layer SECOND (Delete/Restore status, category name/slug, catalog type)
    try {
      if (supaProducts && supaProducts.length > 0) {
        const catMap: Record<string, { name: string; slug: string }> = {};
        for (const c of catRows) {
          catMap[c.id] = { name: c.name, slug: c.slug };
        }

        const supaById = new Map<string, CachedSupabaseProduct>();
        const supaBySku = new Map<string, CachedSupabaseProduct>();
        for (const sp of supaProducts) {
          if (sp.id) supaById.set(sp.id, sp);
          if (sp.sku) supaBySku.set(sp.sku.trim().toUpperCase(), sp);
        }

        for (let i = 0; i < products.length; i++) {
          const prod = products[i] as any;
          const skuKey = prod.sku ? String(prod.sku).trim().toUpperCase() : '';
          const sp = supaById.get(prod.id) || (skuKey ? supaBySku.get(skuKey) : null);
          if (sp) {
            const ovTime = prod.override_updated_at ? new Date(prod.override_updated_at).getTime() : 0;
            const spTime = sp.updated_at ? new Date(sp.updated_at).getTime() : 0;
            const isRecentSupa = sp.updated_at ? sp.updated_at >= '2026-11-13' : false;

            if (sp.status === 'Deleted') {
              deletedIndices.add(i);
              continue;
            } else if (deletedIndices.has(i) && sp.status === 'Published' && isRecentSupa && spTime >= ovTime) {
              deletedIndices.delete(i);
            }

            if (sp.category_id && catMap[sp.category_id] && (spTime >= ovTime || (isRecentSupa && ovTime === 0) || !prod.category_name)) {
              prod.category_name = catMap[sp.category_id].name;
              prod.category_slug = catMap[sp.category_id].slug;
            }
            if (sp.catalog_type && (sp.category_id !== null || spTime >= ovTime || isRecentSupa)) {
              prod.catalogType = sp.catalog_type;
              if (sp.catalog_type === 'tuulo') prod.color = 'ตามภาพ';
            }
            if (sp.name && (spTime >= ovTime || isRecentSupa)) {
              prod.name = sp.name;
            }
            if (sp.description !== undefined && sp.description !== null && (spTime >= ovTime || isRecentSupa)) {
              prod.description = sp.description;
            }
          }
        }

        // Append newly added Published products from Supabase if missing from SQLite / Netlify Blobs
        if (link.sharing_mode === 'FULL_CATALOG') {
          const seenProdIds = new Set([
            ...products.map((p: any) => String(p.id)),
            ...appendedNewProducts.map((p: any) => String(p.id)),
          ]);
          const seenProdSkus = new Set([
            ...products.map((p: any) => (p.sku ? String(p.sku).trim().toUpperCase() : '')).filter(Boolean),
            ...appendedNewProducts.map((p: any) => (p.sku ? String(p.sku).trim().toUpperCase() : '')).filter(Boolean),
          ]);
          const effectiveFilter = link.catalog_filter || link.catalog_id;

          for (const sp of supaProducts) {
            if (!sp.id || !sp.sku || !sp.name || sp.status === 'Deleted') continue;
            const spSku = sp.sku.trim().toUpperCase();
            if (seenProdIds.has(String(sp.id)) || seenProdSkus.has(spSku)) continue;

            const spCatalog = sp.catalog_type || 'knockdown';
            if (effectiveFilter && effectiveFilter !== 'all' && spCatalog !== effectiveFilter) continue;

            seenProdIds.add(String(sp.id));
            seenProdSkus.add(spSku);

            const spImgs = Array.isArray(sp.images) ? sp.images : [];
            const spRefImgs = Array.isArray(sp.ref_images) ? sp.ref_images : (sp.ref_image_url ? [sp.ref_image_url] : []);
            const catInfo = sp.category_id && catMap[sp.category_id] ? catMap[sp.category_id] : null;

            appendedNewProducts.push({
              id: sp.id,
              sku: sp.sku,
              name: sp.name,
              description: sp.description || '',
              category_name: catInfo ? catInfo.name : 'ทั่วไป',
              category_slug: catInfo ? catInfo.slug : undefined,
              catalogType: spCatalog,
              pageNum: sp.page_num || 999,
              price: 0,
              sizeText: sp.size_text || null,
              width: sp.width ?? null,
              height: sp.height ?? null,
              depth: sp.depth ?? null,
              color: spCatalog === 'tuulo' ? 'ตามภาพ' : (sp.color || null),
              created_at: sp.created_at || sp.updated_at || new Date().toISOString(),
              updated_at: sp.updated_at || new Date().toISOString(),
              refImageUrl: sp.ref_image_url || spRefImgs[0] || null,
              refImages: spRefImgs,
              refFilename: sp.ref_filename || null,
              primaryImageUrl: spImgs[0] || null,
              images: spImgs,
            });
          }
        }
      }
    } catch (supaErr) {
      console.warn('Customer Supabase overlay warning:', supaErr);
    }

    const activeProducts = [
      ...(deletedIndices.size > 0 ? products.filter((_, idx) => !deletedIndices.has(idx)) : products),
      ...appendedNewProducts,
    ];

    // 2. Overlay latest real-time prices from Supabase PostgreSQL (product_prices + price_change_history)
    if (link.price_tier_id && !isNoPriceTier) {
      try {
        const supaPrices = supaPricesRes && Array.isArray((supaPricesRes as any).data) ? (supaPricesRes as any).data : [];
        if (supaPrices.length > 0) {
          const priceMap = new Map<string, number>();
          for (const sp of supaPrices) {
            if (sp.product_id && sp.price !== null && sp.price !== undefined) {
              priceMap.set(String(sp.product_id).trim().toUpperCase(), Number(sp.price));
            }
          }
          for (const prod of activeProducts) {
            const idKey = prod.id ? String(prod.id).trim().toUpperCase() : '';
            const skuKey = prod.sku ? String(prod.sku).trim().toUpperCase() : '';
            if (idKey && priceMap.has(idKey)) {
              prod.price = priceMap.get(idKey)!;
            } else if (skuKey && priceMap.has(skuKey)) {
              prod.price = priceMap.get(skuKey)!;
            }
          }
        }

        // Also overlay latest price from price_change_history (handles bulk-commit & historical updates)
        if (Array.isArray(supaPriceHistory) && supaPriceHistory.length > 0) {
          const latestHistoryPrice = new Map<string, number>();
          for (const h of supaPriceHistory) {
            if (h.price_tier_id !== link.price_tier_id || !h.product_id) continue;
            const key = String(h.product_id).trim().toUpperCase();
            if (!latestHistoryPrice.has(key) && h.new_price !== null && h.new_price !== undefined) {
              latestHistoryPrice.set(key, Number(h.new_price));
            }
          }
          if (latestHistoryPrice.size > 0) {
            for (const prod of activeProducts) {
              const idKey = prod.id ? String(prod.id).trim().toUpperCase() : '';
              const skuKey = prod.sku ? String(prod.sku).trim().toUpperCase() : '';
              if (skuKey && latestHistoryPrice.has(skuKey)) {
                prod.price = latestHistoryPrice.get(skuKey)!;
              } else if (idKey && latestHistoryPrice.has(idKey)) {
                prod.price = latestHistoryPrice.get(idKey)!;
              }
            }
          }
        }
      } catch (err) {
        console.warn('Customer catalog Supabase price overlay error:', err);
      }
    }

    if (isNoPriceTier) {
      for (const prod of activeProducts) {
        prod.price = null;
      }
    }

    // Convert all images to high-speed Cloudflare R2 CDN URLs & sanitize separation
    for (const prod of activeProducts) {
      if (prod.refImageUrl) prod.refImageUrl = formatImageUrlToR2(prod.refImageUrl);
      if (Array.isArray(prod.refImages)) {
        prod.refImages = prod.refImages.map((img: string) => formatImageUrlToR2(img)).filter(Boolean);
      } else if (prod.refImageUrl) {
        prod.refImages = [prod.refImageUrl];
      }
      if (Array.isArray(prod.images)) {
        prod.images = prod.images
          .filter((img: string) => !String(img).includes('/ref/') && !String(img).includes('catalogs/ref/'))
          .map((img: string) => formatImageUrlToR2(img))
          .filter(Boolean);
      }
    }

    // Sanitize customer name to ensure VIP / tier names are NEVER revealed in the customer header
    let sanitizedCustomerName = link.customer_name ? link.customer_name.replace(/\s*\(?\bVIP\b\)?/gi, '').trim() : '';
    if (!sanitizedCustomerName) sanitizedCustomerName = 'แคตตาล็อกสินค้าทางการ';

    // Filter products by catalog filter if in full catalog mode (guarantees tuulo and knockdown isolation)
    // Also ensure products without a price (price <= 0 or null) only appear in no-price catalogs
    const effectiveCatalogFilter = link.catalog_filter || link.catalog_id;
    let finalDisplayProducts =
      link.sharing_mode === 'FULL_CATALOG' && effectiveCatalogFilter && effectiveCatalogFilter !== 'all'
        ? activeProducts.filter((p) => p.catalogType === effectiveCatalogFilter)
        : activeProducts;

    if (link.sharing_mode === 'FULL_CATALOG' && !isNoPriceTier) {
      finalDisplayProducts = finalDisplayProducts.filter((p) => p.price !== null && p.price !== undefined && Number(p.price) > 0);
    }

    // Strategy 4: Data Trimming - Strip internal database IDs and unused heavy fields (guarantee unique id for cart/selection)
    const trimmedProducts = finalDisplayProducts.map((p) => {
      const item: any = {
        id: p.id || p.sku,
        sku: p.sku,
        name: p.name,
        catalogType: p.catalogType,
        category_name: p.category_name,
        category_slug: p.category_slug,
        sizeText: p.sizeText,
        refImageUrl: p.refImageUrl,
        refImages: p.refImages || (p.refImageUrl ? [p.refImageUrl] : []),
        refFilename: p.refFilename,
        graphicFilename: p.graphicFilename,
        pageNum: p.pageNum,
        color: p.color,
        created_at: p.created_at,
        updated_at: p.updated_at,
        images: p.images,
        price: p.price,
      };
      if (link.sharing_mode === 'SINGLE_PRODUCT' && p.description) {
        item.description = p.description;
      }
      return item;
    });

    // Strategy 3: Netlify Edge CDN Caching & Realtime Freshness
    const urlObj = new URL(request.url);
    const forceRefresh = urlObj.searchParams.get('refresh') === '1' || urlObj.searchParams.has('nocache');

    // Resolve Sales Rep Contact (Priority: URL query param ?rep=admin02 / ?sales=admin02 > Link Creator in DB)
    const repParam = urlObj.searchParams.get('rep') || urlObj.searchParams.get('sales') || urlObj.searchParams.get('seller') || urlObj.searchParams.get('by') || urlObj.searchParams.get('admin');
    const targetRepIdentifier = repParam || link.creator_username || link.created_by;
    const salesRep = getSalesRepContact(targetRepIdentifier);

    const cacheHeader = forceRefresh
      ? 'no-store, no-cache, must-revalidate, max-age=0'
      : 'public, max-age=0, s-maxage=15, stale-while-revalidate=120';

    return NextResponse.json({
      success: true,
      customerName: sanitizedCustomerName,
      sharingMode: link.sharing_mode,
      catalogFilter: link.catalog_filter || 'all',
      salesRep,
      products: trimmedProducts,
    }, {
      headers: {
        'Cache-Control': cacheHeader,
        'CDN-Cache-Control': cacheHeader,
        'Netlify-CDN-Cache-Control': cacheHeader,
      },
    });
  } catch (error) {
    console.error('Customer catalog error:', error);
    return NextResponse.json({ error: 'ไม่สามารถโหลดแคตตาล็อกสินค้าได้' }, { status: 500 });
  }
}
