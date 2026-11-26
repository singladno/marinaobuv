import Groq from 'groq-sdk';
import { PrismaClient } from '@prisma/client';
import { GroqGroupingService } from './groq-grouping-service';
import { RuleBasedGroupingService } from './rule-based-grouping-service';
import { SimpleProductService } from './simple-product-service';
import { AnalysisValidationService } from './analysis-validation-service';
import { FixedColorMappingService } from './fixed-color-mapping-service';
import { ParsingProgressService } from './parsing-progress-service';
import { getCategoryTree, getLeafCategories } from '../catalog-categories';
import { getGroqConfig } from '../groq-proxy-config';
import { getTextModel, getVisionModel } from '../llm-models';
import { uploadImage, getObjectKey, getPublicUrl } from '../storage';
import { withRetry } from '../../utils/retry';
import { getTokenLogger } from '../utils/groq-token-logger';
import { groqChatCompletion } from './groq-api-wrapper';
import {
  TEXT_ANALYSIS_SYSTEM_PROMPT,
  TEXT_ANALYSIS_USER_PROMPT,
} from '../prompts/text-analysis-prompts';
import {
  IMAGE_ANALYSIS_SYSTEM_PROMPT,
  IMAGE_ANALYSIS_USER_PROMPT,
} from '../prompts/image-analysis-prompts';
import {
  CATEGORY_ANALYSIS_SYSTEM_PROMPT,
  CATEGORY_ANALYSIS_USER_PROMPT,
} from '../prompts/category-analysis-prompts';
import {
  generateSizesExtractionSystemPrompt,
  generateSizesExtractionUserPrompt,
} from '../prompts/sizes-extraction-prompts';
import {
  PRICE_EXTRACTION_SYSTEM_PROMPT,
  PRICE_EXTRACTION_USER_PROMPT,
} from '../prompts/price-extraction-prompts';
import {
  GENDER_EXTRACTION_SYSTEM_PROMPT,
  GENDER_EXTRACTION_USER_PROMPT,
} from '../prompts/gender-extraction-prompts';
import { normalizeToStandardColor } from '../constants/colors';
import { readWaMulticolorPackFromAgLabels } from './multicolor-pack-detection';
import { normalizeSizeRows } from '../utils/size-label';
import { tryParseSizesFromText } from '../utils/parse-sizes-from-text';
import { ensureMulticolorPackDescription } from '../utils/multicolor-pack-copy';
import { sumSizeCounts } from '../utils/pack-pairs-from-text';
import { logError, logger, logServerError } from '@/lib/server/logger';

export class GroqSequentialProcessor {
  private groq: Groq | null = null;
  private prisma: PrismaClient;
  private groupingService: GroqGroupingService;
  private ruleBasedGroupingService: RuleBasedGroupingService;
  private batchProductService: SimpleProductService;
  private validationService: AnalysisValidationService;
  private colorMappingService: FixedColorMappingService;
  private progressService?: ParsingProgressService;

  constructor(
    prismaClient: PrismaClient,
    progressService?: ParsingProgressService
  ) {
    this.prisma = prismaClient;
    this.progressService = progressService;
    this.groupingService = new GroqGroupingService();
    this.ruleBasedGroupingService = new RuleBasedGroupingService();
    this.batchProductService = new SimpleProductService();
    this.validationService = new AnalysisValidationService();
    this.colorMappingService = new FixedColorMappingService();
  }

  private async initializeGroq(): Promise<Groq> {
    if (!this.groq) {
      const config = await getGroqConfig();
      this.groq = new Groq(config);
    }
    return this.groq;
  }

  /**
   * Process messages sequentially: Group → Analysis → Colors
   */
  async processMessagesToProducts(messageIds: string[]): Promise<{
    anyProcessed: boolean;
    finalizedMessageIds: string[];
    productsCreated: number;
  }> {
    logger.debug(
      `🚀 Starting Groq sequential processing for ${messageIds.length} messages`
    );

    try {
      // Step 1: Group messages using rule-based logic (no LLM needed)
      logger.debug('📊 Step 1: Grouping messages using rule-based logic...');
      const groupingResult = await this.groupMessagesWithRules(messageIds);
      const groups = groupingResult.groups;
      const debugInfo = null; // No debug info for rule-based grouping

      // Mark skipped messages (in the middle) as processed to avoid mixing with next batch
      if (groupingResult.skippedMessageIds.length > 0) {
        logger.debug(
          `📝 Marking ${groupingResult.skippedMessageIds.length} skipped messages (in middle) as processed`
        );
        await this.prisma.whatsAppMessage.updateMany({
          where: { id: { in: groupingResult.skippedMessageIds } },
          data: { processed: true },
        });
      }

      // Leave ungrouped messages at the end unprocessed (they'll be picked up in next batch)
      if (groupingResult.ungroupedEndMessageIds.length > 0) {
        logger.debug(
          `📝 Leaving ${groupingResult.ungroupedEndMessageIds.length} ungrouped messages at end unprocessed (will process in next batch)`
        );
        // These messages remain unprocessed (processed: false) - no action needed
      }

      if (groups.length === 0) {
        logger.debug('❌ No valid message groups found');
        return {
          anyProcessed: false,
          finalizedMessageIds: [],
          productsCreated: 0,
        };
      }

      logger.debug(`✅ Found ${groups.length} message groups`);

      // Step 2: Process each group sequentially
      const processedProducts: string[] = [];

      for (const group of groups) {
        try {
          logger.debug(
            `🔄 Processing group ${group.groupId} with ${group.messageIds.length} messages`
          );

          // Trust LLM - if it created a group, it's valid
          // No manual validation - let LLM decide what constitutes a valid product
          logger.debug(
            `✅ Accepting LLM-created group ${group.groupId} (trusting LLM judgment)`
          );

          // Create inactive product
          const productResult =
            await this.batchProductService.createInactiveProduct({
              messageIds: group.messageIds,
              productContext: group.productContext,
              confidence: group.confidence,
              gptRequest: undefined, // No debug info for rule-based grouping
              gptResponse: undefined, // No debug info for rule-based grouping
            });

          // Skip processing if this is a dummy product ID (already processed)
          if (productResult.productId === 'skipped-already-processed') {
            logger.debug(
              `⚠️ Skipping processing for already processed messages in group ${group.groupId}`
            );
            continue;
          }

          // Each group gets its own product - no duplicate checking needed

          // Set a timeout for the entire processing pipeline
          const processingTimeout = 10 * 60 * 1000; // 10 minutes
          const startTime = Date.now();

          try {
            // Step 3: Analyze product with Groq
            logger.debug(
              `🔍 Step 2: Analyzing product ${productResult.productId}...`
            );
            await this.analyzeProductWithGroq(
              productResult.productId,
              group.messageIds
            );

            // Check timeout
            if (Date.now() - startTime > processingTimeout) {
              throw new Error('Processing timeout exceeded');
            }

            // Step 4: Upload images to S3
            logger.debug(
              `📤 Step 3: Uploading images to S3 for product ${productResult.productId}...`
            );
            await this.uploadImagesToS3(
              productResult.productId,
              group.messageIds
            );

            // Check timeout
            if (Date.now() - startTime > processingTimeout) {
              throw new Error('Processing timeout exceeded');
            }

            // Step 5: Detect colors with Groq
            logger.debug(
              `🎨 Step 4: Detecting colors for product ${productResult.productId}...`
            );
            await this.detectColorsWithGroq(
              productResult.productId,
              group.messageIds
            );

            // Check timeout
            if (Date.now() - startTime > processingTimeout) {
              throw new Error('Processing timeout exceeded');
            }

            // Trust LLM - activate product without validation
            // LLM has already validated the product structure
            logger.debug(
              `✅ Activating product ${productResult.productId} (trusting LLM analysis)...`
            );
            await this.batchProductService.activateProduct(
              productResult.productId
            );
          } catch (processingError) {
            logError(
              `❌ Error processing product ${productResult.productId}:`,
              processingError instanceof Error
                ? processingError.message
                : JSON.stringify(processingError)
            );

            // Handle different error types appropriately
            const errorMessage =
              processingError instanceof Error
                ? processingError.message
                : String(processingError);

            if (errorMessage.includes('No valid content for analysis')) {
              logger.debug(
                `⚠️ Group has no valid content - marking messages as unprocessed for future grouping`
              );
              // Reset messages so they can be regrouped
              await this.prisma.whatsAppMessage.updateMany({
                where: { id: { in: group.messageIds } },
                data: {
                  processed: false,
                  draftProductId: null,
                },
              });
              // Delete the invalid product
              await this.deleteInvalidProduct(productResult.productId);
            } else if (
              errorMessage.includes('Product deleted: missing required data')
            ) {
              logger.debug(
                `⚠️ Product deleted due to missing price/sizes - messages already reset for reprocessing`
              );
              // Product was already deleted and messages reset in updateProductWithAnalysis
              // No need to delete again, just log and continue
            } else {
              // Check if this is a JSON validation error - these are retryable
              const isJsonValidationError =
                errorMessage.includes('json_validate_failed') ||
                errorMessage.includes('Failed to validate JSON') ||
                errorMessage.includes('Failed to generate JSON');

              if (isJsonValidationError) {
                logger.debug(
                  `⚠️ JSON validation error for product ${productResult.productId} - resetting messages for retry (product will be reprocessed)`
                );
                // Reset messages so they can be reprocessed on next run
                await this.prisma.whatsAppMessage.updateMany({
                  where: { id: { in: group.messageIds } },
                  data: {
                    processed: false,
                    draftProductId: null,
                  },
                });
                // Delete the failed product so it can be recreated on retry
                await this.deleteInvalidProduct(productResult.productId);
              } else {
                logger.debug(
                  `🗑️ Cleaning up failed product ${productResult.productId}...`
                );
                // Clean up the failed product
                await this.deleteInvalidProduct(productResult.productId);
              }
            }
            // Don't re-throw - continue processing remaining groups
            // The error is already logged, and we want to process all groups in the batch
            logger.debug(
              `⚠️ Skipping product ${productResult.productId} due to error, continuing with next group...`
            );
            continue; // Continue to next group instead of throwing
          }

          processedProducts.push(productResult.productId);
          logger.debug(
            `✅ Successfully processed product ${productResult.productId}`
          );
        } catch (error) {
          logServerError(`❌ Error processing group ${group.groupId}:`, error);
          logger.debug(`⚠️ Continuing with next group...`);
        }
      }

      logger.debug(
        `🎉 Sequential processing completed: ${processedProducts.length} products processed`
      );
      return {
        anyProcessed: true,
        finalizedMessageIds: messageIds,
        productsCreated: processedProducts.length,
      };
    } catch (error) {
      logServerError('❌ Error in sequential processing:', error);
      return {
        anyProcessed: false,
        finalizedMessageIds: [],
        productsCreated: 0,
      };
    }
  }

  /**
   * Group messages using rule-based logic (no LLM)
   */
  private async groupMessagesWithRules(messageIds: string[]): Promise<{
    groups: any[];
    groupedMessageIds: string[];
    skippedMessageIds: string[];
    ungroupedEndMessageIds: string[];
  }> {
    const messages = await this.prisma.whatsAppMessage.findMany({
      where: { id: { in: messageIds } },
      orderBy: { createdAt: 'asc' },
    });

    if (messages.length === 0) {
      return {
        groups: [],
        groupedMessageIds: [],
        skippedMessageIds: [],
        ungroupedEndMessageIds: [],
      };
    }

    // Prepare messages for grouping
    const messagesForGrouping = messages.map((msg: any) => ({
      id: msg.id,
      text: msg.text,
      type: msg.type,
      createdAt: msg.createdAt,
      from: msg.from,
      senderId: msg.providerId,
      mediaUrl: msg.mediaUrl || null,
      chatId: msg.chatId,
      timestamp: msg.createdAt,
    }));

    // Use rule-based grouping service (no LLM) with tracking
    const result =
      await this.ruleBasedGroupingService.groupMessagesWithTracking(
        messagesForGrouping
      );

    logger.debug(
      `✅ Rule-based grouping: ${messages.length} messages → ${result.groups.length} groups`
    );
    logger.debug(
      `   - Grouped: ${result.groupedMessageIds.length}, Skipped (middle): ${result.skippedMessageIds.length}, Ungrouped (end): ${result.ungroupedEndMessageIds.length}`
    );

    return result;
  }

  /**
   * Group messages using Groq with debug info
   */
  private async groupMessagesWithGroqDebug(messageIds: string[]): Promise<{
    groups: any[];
    debugInfo: any;
  }> {
    const messages = await this.prisma.whatsAppMessage.findMany({
      where: { id: { in: messageIds } },
      orderBy: { createdAt: 'asc' },
    });

    if (messages.length === 0) return { groups: [], debugInfo: null };

    // Prepare messages for grouping
    const messagesForGrouping = messages.map((msg: any) => ({
      id: msg.id,
      text: msg.text,
      type: msg.type,
      createdAt: msg.createdAt,
      senderId: msg.providerId,
      mediaUrl: msg.mediaUrl || null, // Include mediaUrl so LLM can identify image messages
    }));

    // Use existing grouping service but with Groq
    return await this.groupingService.groupMessagesWithDebug(
      messagesForGrouping
    );
  }

  /**
   * Validate product results after Groq processing
   */
  private async deleteInvalidProduct(productId: string): Promise<void> {
    try {
      logger.debug(`🗑️ Deleting invalid product ${productId}...`);

      // Check if product exists first
      const product = await this.prisma.product.findUnique({
        where: { id: productId },
        select: { id: true },
      });

      if (!product) {
        logger.debug(`⚠️ Product ${productId} not found, skipping deletion`);
        return;
      }

      // Delete associated images first
      const deletedImages = await this.prisma.productImage.deleteMany({
        where: { productId },
      });
      logger.debug(`✅ Deleted ${deletedImages.count} product images`);

      // Delete the product
      await this.prisma.product.delete({
        where: { id: productId },
      });
      logger.debug(`✅ Deleted invalid product ${productId}`);
    } catch (error) {
      logServerError(`❌ Error deleting invalid product ${productId}:`, error);
    }
  }

  private async validateProductResults(productId: string): Promise<boolean> {
    try {
      const product = await this.prisma.product.findUnique({
        where: { id: productId },
        select: {
          name: true,
          description: true,
          pricePair: true,
          gender: true,
          season: true,
          sizes: true,
          material: true,
          images: {
            select: {
              id: true,
            },
          },
        },
      });

      if (!product) {
        logger.debug(`❌ Product ${productId} not found`);
        return false;
      }

      // Check if product has essential data
      // Allow name to be "Processing..." since it will be updated by image analysis
      const hasName =
        product.name &&
        product.name.trim().length > 0 &&
        product.name !== 'Processing...' &&
        product.name !== 'Untitled Product';
      const hasDescription =
        product.description && product.description.trim().length > 0;
      const hasPrice = product.pricePair && product.pricePair.toNumber() > 0;
      const hasGender =
        product.gender && ['MALE', 'FEMALE'].includes(product.gender);
      const hasSeason =
        product.season &&
        ['SPRING', 'SUMMER', 'AUTUMN', 'WINTER'].includes(product.season);
      const hasSizes =
        product.sizes &&
        Array.isArray(product.sizes) &&
        (product.sizes as any[]).length > 0;
      const hasImages = product.images && product.images.length > 0;

      logger.debug(`🔍 Validating product ${productId}:`);
      logger.debug(
        `  Name: ${hasName ? '✅' : '⚠️'} (${product.name}) - Optional`
      );
      logger.debug(`  Description: ${hasDescription ? '✅' : '⚠️'} - Optional`);
      logger.debug(`  Price: ${hasPrice ? '✅' : '❌'} (${product.pricePair})`);
      logger.debug(`  Gender: ${hasGender ? '✅' : '❌'} (${product.gender})`);
      logger.debug(`  Season: ${hasSeason ? '✅' : '❌'} (${product.season})`);
      logger.debug(
        `  Sizes: ${hasSizes ? '✅' : '❌'} (${Array.isArray(product.sizes) ? (product.sizes as any[]).length : 0} sizes)`
      );
      logger.debug(
        `  Images: ${hasImages ? '✅' : '❌'} (${product.images.length} images)`
      );

      // Product is invalid if it has no images or missing essential data
      const isValid =
        hasPrice && hasGender && hasSeason && hasSizes && hasImages;
      logger.debug(
        `  Overall validation: ${isValid ? '✅ VALID' : '❌ INVALID'}`
      );

      return Boolean(isValid);
    } catch (error) {
      logServerError(`❌ Error validating product ${productId}:`, error);
      return false;
    }
  }

  /**
   * Validate group has both image and text content
   */
  private async validateGroupContent(messageIds: string[]): Promise<boolean> {
    const messages = await this.prisma.whatsAppMessage.findMany({
      where: { id: { in: messageIds } },
      select: {
        type: true,
        text: true,
        mediaUrl: true,
      },
    });

    logger.debug(
      `🔍 Validating group content for ${messageIds.length} messages:`
    );
    messages.forEach((msg: any, index: number) => {
      logger.debug(
        `  Message ${index + 1}: type="${msg.type}", text="${msg.text?.substring(0, 50)}...", mediaUrl="${msg.mediaUrl ? 'YES' : 'NO'}"`
      );
    });

    // Check for text messages: textMessage, extendedTextMessage types are text messages
    // extendedTextMessage is a text message type - if the type is extendedTextMessage, it IS text
    // even if the text field is empty or minimal (the type itself indicates it's a text message)
    const hasText = messages.some((msg: any) => {
      // extendedTextMessage and textMessage are text message types by definition
      // If type is extendedTextMessage, it's a text message regardless of text field content
      if (msg.type === 'extendedTextMessage' || msg.type === 'textMessage') {
        // For extendedTextMessage, the type itself indicates it's text, but we still check text exists
        // Some extendedTextMessage may have text in rawPayload even if text field is empty
        return (
          msg.text && typeof msg.text === 'string' && msg.text.trim().length > 0
        );
      }

      // For other types, check if they have text content
      return (
        msg.text && typeof msg.text === 'string' && msg.text.trim().length > 0
      );
    });

    const hasImage = messages.some(
      (msg: any) =>
        msg.mediaUrl && (msg.type === 'image' || msg.type === 'imageMessage')
    );

    logger.debug(`  ✅ Has text: ${hasText}`);
    logger.debug(`  ✅ Has image: ${hasImage}`);

    // Basic content validation - only check for text and images
    // Author validation is left to LLM (it's instructed to group only same-author messages)
    if (!hasText || !hasImage) {
      logger.debug(`  ❌ Invalid group: missing text or images`);
      return false;
    }

    logger.debug(`  ✅ Valid group: has text, has image`);
    return true;
  }

  /**
   * Recover image-only groups by finding nearby text messages
   */
  private async recoverImageOnlyGroup(
    imageMessageIds: string[]
  ): Promise<string[]> {
    // Get the image messages to find their timestamps and author
    const imageMessages = await this.prisma.whatsAppMessage.findMany({
      where: { id: { in: imageMessageIds } },
      select: {
        id: true,
        createdAt: true,
        from: true,
        providerId: true,
        chatId: true,
        type: true,
        mediaUrl: true,
        text: true,
      },
      orderBy: { createdAt: 'asc' },
    });

    if (imageMessages.length === 0) return imageMessageIds;

    // Check if group is actually image-only
    const hasAnyText = imageMessages.some(
      (msg: any) =>
        (msg.type === 'textMessage' || msg.type === 'extendedTextMessage') &&
        msg.text
    );
    if (hasAnyText) return imageMessageIds; // Already has text, no recovery needed

    // Get time range (first and last image timestamps)
    const firstTimestamp = new Date(imageMessages[0].createdAt).getTime();
    const lastTimestamp = new Date(
      imageMessages[imageMessages.length - 1].createdAt
    ).getTime();

    // Get author (from first message)
    const author = imageMessages[0].providerId || imageMessages[0].from;
    if (!author) return imageMessageIds;

    // Search for text messages within 120 seconds before first image or after last image
    const searchWindowMs = 120 * 1000; // 120 seconds
    const searchStart = new Date(firstTimestamp - searchWindowMs);
    const searchEnd = new Date(lastTimestamp + searchWindowMs);

    logger.debug(
      `  🔍 Searching for text messages: ${searchStart.toISOString()} to ${searchEnd.toISOString()}`
    );

    // Find text messages from same author in the time window
    const textMessages = await this.prisma.whatsAppMessage.findMany({
      where: {
        chatId: imageMessages[0].chatId,
        id: { notIn: imageMessageIds }, // Don't include already grouped messages
        processed: false, // Only unprocessed messages
        type: { in: ['textMessage', 'extendedTextMessage'] },
        text: { not: null },
        OR: [{ providerId: author }, { from: author }],
        createdAt: {
          gte: searchStart,
          lte: searchEnd,
        },
      },
      select: { id: true, text: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
      take: 5, // Limit to 5 closest text messages
    });

    if (textMessages.length === 0) {
      logger.debug(`  ❌ No text messages found for recovery`);
      return imageMessageIds;
    }

    // Filter to messages that actually have text content
    const validTextMessages = textMessages.filter(
      (msg: any) => msg.text && msg.text.trim().length > 0
    );

    if (validTextMessages.length === 0) {
      logger.debug(`  ❌ No valid text messages found for recovery`);
      return imageMessageIds;
    }

    logger.debug(
      `  ✅ Found ${validTextMessages.length} text messages for recovery`
    );

    // Return original image IDs + recovered text message IDs
    return [...imageMessageIds, ...validTextMessages.map((m: any) => m.id)];
  }

  /**
   * Validate sequence - relaxed to allow ITIIII patterns (2 changes) for same-author groups
   * This allows valid product patterns: Image → Text → Images (e.g., ITIIII)
   */
  private validateSequenceTypeChanges(messages: any[]): boolean {
    if (messages.length < 2) return true;

    // Sort messages by timestamp
    const sortedMessages = [...messages].sort(
      (a, b) =>
        new Date(a.createdAt || a.timestamp).getTime() -
        new Date(b.createdAt || b.timestamp).getTime()
    );

    // Check if all messages are from same author (relaxed rules for same author)
    const senderIds = sortedMessages
      .map(msg => msg.senderId || msg.from || msg.providerId)
      .filter(id => id && id !== 'unknown');
    const allSameAuthor = senderIds.length > 0 && new Set(senderIds).size === 1;

    // Create type sequence: 'T' for text, 'I' for image
    // extendedTextMessage and textMessage are text message types - explicitly recognize them
    const types = sortedMessages.map(msg => {
      // extendedTextMessage and textMessage are text message types
      // For these types, we check if text field exists and has content
      const isTextMessageType =
        msg.type === 'textMessage' || msg.type === 'extendedTextMessage';

      // Check if message has text content
      const hasText =
        msg.text && typeof msg.text === 'string' && msg.text.trim().length > 0;

      const hasImage =
        msg.mediaUrl && (msg.type === 'image' || msg.type === 'imageMessage');

      if (hasText && hasImage) return 'B'; // Both
      if (hasText) return 'T';
      if (hasImage) return 'I';
      return 'N'; // Neither
    });

    // Count type changes
    let typeChanges = 0;
    for (let i = 1; i < types.length; i++) {
      if (types[i] !== types[i - 1]) {
        typeChanges++;
      }
    }

    logger.debug(
      `  🔍 Sequence types: ${types.join('')}, changes: ${typeChanges}`
    );

    // Check if this is a common valid pattern (IT* or TI* patterns)
    // These are natural product sequences: Image → Text → Images or Text → Images → Text
    // Patterns like ITIII, ITII, TIIIIT, IIIITI are all valid 2-change sequences
    const sequenceStr = types.join('');
    const isCommonValidPattern =
      sequenceStr.startsWith('IT') || // Image → Text → Images (ITIII, ITII, etc.)
      sequenceStr.startsWith('TI') || // Text → Images → Text (TIIIIT, etc.)
      sequenceStr.includes('ITI') || // Contains Image → Text → Image anywhere
      sequenceStr.includes('TIT') || // Contains Text → Image → Text anywhere
      /^I+TI+$/.test(sequenceStr) || // Pattern: Images → Text → Images (IIIITI, IITII, etc.)
      /^T+IT+$/.test(sequenceStr); // Pattern: Text → Images → Text

    // Allow up to 2 type changes if:
    // 1. All messages from same author, OR
    // 2. It's a common valid pattern (ITIIII, TIIIT, etc.)
    // This handles cases where author detection fails but pattern is clearly valid
    const maxChanges = allSameAuthor || isCommonValidPattern ? 2 : 1;
    const isValid = typeChanges <= maxChanges;

    if (isValid && typeChanges === 2) {
      const reason = allSameAuthor
        ? 'same-author group'
        : isCommonValidPattern
          ? 'common valid pattern (IT*/TI*)'
          : '';
      logger.debug(
        `  ✅ Sequence validation: ${isValid} (allowed 2 changes for ${reason})`
      );
    } else {
      logger.debug(
        `  ${isValid ? '✅' : '❌'} Sequence validation: ${isValid}`
      );
    }

    return isValid;
  }

  /**
   * Extract sizes from text using separate LLM call with DB size variants
   * Sizes are loaded from pre-analyzed file (generated once by analyze-db-sizes.ts)
   */
  private async extractSizesWithGroq(
    productId: string,
    textContents: string
  ): Promise<{
    sizes: Array<{ size: string; count: number }>;
    packPairs: number | null;
  } | null> {
    try {
      logger.debug(`📏 Extracting sizes for product ${productId}`);

      const deterministic = tryParseSizesFromText(textContents);
      if (deterministic?.sizes.length) {
        logger.debug(
          `📏 Deterministic sizes (${deterministic.source}) for ${productId}`
        );
        return {
          sizes: normalizeSizeRows(deterministic.sizes),
          packPairs: deterministic.packPairs,
        };
      }

      const groq = await this.initializeGroq();
      const response = await groqChatCompletion(
        groq,
        {
          model: getTextModel(),
          messages: [
            {
              role: 'system',
              content: generateSizesExtractionSystemPrompt(), // Loads sizes from file automatically
            },
            {
              role: 'user',
              content: generateSizesExtractionUserPrompt(textContents),
            },
          ],
          response_format: { type: 'json_object' },
          temperature: 0.3, // Lower temperature for more consistent size extraction
          max_tokens: 1000,
        },
        `sizes-extraction-${productId}`,
        {
          maxRetries: 5,
          baseDelayMs: 2000,
          maxDelayMs: 60000,
          timeoutMs: 120000,
        }
      );

      // Log token usage
      if ('usage' in response && response.usage) {
        getTokenLogger().log(
          'sizes-extraction',
          getTextModel(),
          response.usage,
          {
            productId,
            textLength: textContents.length,
          }
        );
      }

      // Type guard
      if (!('choices' in response)) {
        throw new Error('Unexpected response type from Groq API');
      }

      const sizesResult = JSON.parse(
        response.choices[0].message.content || '{}'
      );

      const sizes = normalizeSizeRows(sizesResult.sizes || []);
      if (sizes.length) {
        return {
          sizes,
          packPairs: sizesResult.packPairs || null,
        };
      }

      // LLM returned empty — last-chance deterministic retry (same helper)
      const fallback = tryParseSizesFromText(textContents);
      if (fallback?.sizes.length) {
        return {
          sizes: normalizeSizeRows(fallback.sizes),
          packPairs: fallback.packPairs,
        };
      }

      return { sizes: [], packPairs: sizesResult.packPairs || null };
    } catch (error) {
      logServerError(
        `❌ Error extracting sizes for product ${productId}:`,
        error
      );
      const fallback = tryParseSizesFromText(textContents);
      if (fallback?.sizes.length) {
        return {
          sizes: normalizeSizeRows(fallback.sizes),
          packPairs: fallback.packPairs,
        };
      }
      // Don't throw - return null to continue without sizes extraction
      return null;
    }
  }

  /**
   * Extract price from text using separate LLM call with very low temperature
   */
  private async extractPriceWithGroq(
    productId: string,
    textContents: string
  ): Promise<number | null> {
    try {
      logger.debug(`💰 Extracting price for product ${productId}`);

      const groq = await this.initializeGroq();
      const response = await groqChatCompletion(
        groq,
        {
          model: getTextModel(),
          messages: [
            {
              role: 'system',
              content: PRICE_EXTRACTION_SYSTEM_PROMPT,
            },
            {
              role: 'user',
              content: PRICE_EXTRACTION_USER_PROMPT(textContents),
            },
          ],
          response_format: { type: 'json_object' },
          temperature: 0.0, // Very low temperature for maximum accuracy
          max_tokens: 500,
        },
        `price-extraction-${productId}`,
        {
          maxRetries: 5,
          baseDelayMs: 2000,
          maxDelayMs: 60000,
          timeoutMs: 120000,
        }
      );

      // Log token usage
      if ('usage' in response && response.usage) {
        getTokenLogger().log(
          'price-extraction',
          getTextModel(),
          response.usage,
          {
            productId,
            textLength: textContents.length,
          }
        );
      }

      // Type guard
      if (!('choices' in response)) {
        throw new Error('Unexpected response type from Groq API');
      }

      const priceResult = JSON.parse(
        response.choices[0].message.content || '{}'
      );

      const price = priceResult.price;
      if (typeof price === 'number' && price > 0) {
        logger.debug(`✅ Extracted price: ${price} for product ${productId}`);
        return price;
      } else {
        logger.debug(
          `⚠️ No valid price found for product ${productId}, returning null`
        );
        return null;
      }
    } catch (error) {
      logServerError(
        `❌ Error extracting price for product ${productId}:`,
        error
      );
      // Don't throw - return null to continue without price extraction
      return null;
    }
  }

  /**
   * Extract gender from text using separate LLM call
   */
  private async extractGenderWithGroq(
    productId: string,
    textContents: string
  ): Promise<'MALE' | 'FEMALE' | null> {
    try {
      logger.debug(`👤 Extracting gender for product ${productId}`);

      const groq = await this.initializeGroq();
      const response = await groqChatCompletion(
        groq,
        {
          model: getTextModel(),
          messages: [
            {
              role: 'system',
              content: GENDER_EXTRACTION_SYSTEM_PROMPT,
            },
            {
              role: 'user',
              content: GENDER_EXTRACTION_USER_PROMPT(textContents),
            },
          ],
          response_format: { type: 'json_object' },
          temperature: 0.2, // Low temperature for consistency
          max_tokens: 500,
        },
        `gender-extraction-${productId}`,
        {
          maxRetries: 5,
          baseDelayMs: 2000,
          maxDelayMs: 60000,
          timeoutMs: 120000,
        }
      );

      // Log token usage
      if ('usage' in response && response.usage) {
        getTokenLogger().log(
          'gender-extraction',
          getTextModel(),
          response.usage,
          {
            productId,
            textLength: textContents.length,
          }
        );
      }

      // Type guard
      if (!('choices' in response)) {
        throw new Error('Unexpected response type from Groq API');
      }

      const genderResult = JSON.parse(
        response.choices[0].message.content || '{}'
      );

      const gender = genderResult.gender;
      if (gender === 'MALE' || gender === 'FEMALE') {
        logger.debug(`✅ Extracted gender: ${gender} for product ${productId}`);
        return gender;
      } else {
        logger.debug(
          `⚠️ No valid gender found for product ${productId}, returning null`
        );
        return null;
      }
    } catch (error) {
      logServerError(
        `❌ Error extracting gender for product ${productId}:`,
        error
      );
      // Don't throw - return null to continue without gender extraction
      return null;
    }
  }

  /**
   * Analyze product using Groq
   */
  private async analyzeProductWithGroq(
    productId: string,
    messageIds: string[]
  ): Promise<void> {
    const messages = await this.prisma.whatsAppMessage.findMany({
      where: { id: { in: messageIds } },
      orderBy: { createdAt: 'asc' },
    });

    // Prepare text content
    const textContents = messages
      .map((m: any) => m.text)
      .filter(Boolean)
      .join('\n\n');

    // Prepare image URLs
    const imageUrls = messages
      .filter((m: any) => m.type === 'imageMessage' && m.mediaUrl)
      .map((m: any) => m.mediaUrl!);

    if (!textContents || imageUrls.length === 0) {
      const missingText = !textContents || textContents.trim().length === 0;
      const missingImages = imageUrls.length === 0;
      logger.debug(
        `⚠️ Group has no valid content for analysis: missingText=${missingText}, missingImages=${missingImages}`
      );
      logger.debug(`  Messages in group: ${messages.length}`);
      logger.debug(
        `  Message types: ${messages.map((m: any) => m.type).join(', ')}`
      );

      // LLM should have created valid groups - if we're here, it failed
      // Reset messages so they can be regrouped properly by LLM
      logger.debug(
        `⚠️ LLM created invalid group (missing ${missingText ? 'text' : ''} ${missingImages ? 'images' : ''}) - resetting messages for regrouping`
      );
      await this.prisma.whatsAppMessage.updateMany({
        where: { id: { in: messageIds } },
        data: {
          processed: false,
          draftProductId: null,
        },
      });

      throw new Error(
        `No valid content for analysis: ${missingText ? 'no text' : ''} ${missingImages ? 'no images' : ''}`
      );
    }

    logger.debug(
      `📤 Analyzing product ${productId} with Groq (${imageUrls.length} images)`
    );

    try {
      // Step 1: Extract price first using separate LLM call with very low temperature
      const extractedPrice = await this.extractPriceWithGroq(
        productId,
        textContents
      );

      // Step 2: Extract gender using separate LLM call
      const extractedGender = await this.extractGenderWithGroq(
        productId,
        textContents
      );

      // Step 3: Extract sizes using separate LLM call with DB variants
      const extractedSizes = await this.extractSizesWithGroq(
        productId,
        textContents
      );

      // Step 4: Use Groq API wrapper with retry and circuit breaker for main analysis
      const groq = await this.initializeGroq();
      const response = await groqChatCompletion(
        groq,
        {
          model: getTextModel(),
          messages: [
            {
              role: 'system',
              content: TEXT_ANALYSIS_SYSTEM_PROMPT,
            },
            {
              role: 'user',
              content: TEXT_ANALYSIS_USER_PROMPT(
                textContents,
                imageUrls.length
              ),
            },
          ],
          response_format: { type: 'json_object' },
          temperature: 0.3, // Balanced temperature for better reasoning while maintaining consistency
          max_tokens: 800,
        },
        `text-analysis-${productId}`,
        {
          maxRetries: 5,
          baseDelayMs: 2000, // Start with 2s for 503 errors
          maxDelayMs: 60000, // Max 60s delay
          timeoutMs: 120000, // 2 minute timeout
        }
      );

      // Log token usage (response is ChatCompletion, not Stream)
      if ('usage' in response && response.usage) {
        getTokenLogger().log('text-analysis', getTextModel(), response.usage, {
          productId,
          messageCount: messageIds.length,
          imageCount: imageUrls.length,
          textLength: textContents.length,
        });
      }

      // Type guard: ensure it's ChatCompletion, not Stream
      if (!('choices' in response)) {
        throw new Error('Unexpected response type from Groq API');
      }

      const analysisResult = JSON.parse(
        response.choices[0].message.content || '{}'
      );

      // Step 5: Merge extracted price into analysis result (price extraction takes priority)
      if (extractedPrice !== null && extractedPrice > 0) {
        logger.debug(
          `✅ Using extracted price: ${extractedPrice} for product ${productId}`
        );
        analysisResult.price = extractedPrice;
      }

      // Step 6: Merge extracted gender into analysis result (gender extraction takes priority)
      if (extractedGender !== null) {
        logger.debug(
          `✅ Using extracted gender: ${extractedGender} for product ${productId}`
        );
        analysisResult.gender = extractedGender;
      }

      // Step 7: Merge extracted sizes into analysis result (sizes extraction takes priority)
      if (
        extractedSizes &&
        extractedSizes.sizes &&
        extractedSizes.sizes.length > 0
      ) {
        logger.debug(
          `✅ Using extracted sizes (${extractedSizes.sizes.length} sizes) for product ${productId}`
        );
        analysisResult.sizes = extractedSizes.sizes;
        const sumCounts = sumSizeCounts(extractedSizes.sizes);
        const gptPackPairs = extractedSizes.packPairs;
        if (gptPackPairs !== null && gptPackPairs !== sumCounts) {
          logger.warn(
            `[sizes] GPT packPairs (${gptPackPairs}) ≠ sum(counts)=${sumCounts} for ${productId} — using sum(counts) as pack total`
          );
        }
        analysisResult.packPairs = sumCounts;
      }

      // Check if analysis has minimum required data (price and sizes)
      // If missing, updateProductWithAnalysis will handle deletion and throw error

      // Prepare GPT debug data
      const gptRequest = JSON.stringify(
        {
          model: getTextModel(),
          messages: [
            {
              role: 'system',
              content: TEXT_ANALYSIS_SYSTEM_PROMPT,
            },
            {
              role: 'user',
              content: TEXT_ANALYSIS_USER_PROMPT(
                textContents,
                imageUrls.length
              ),
            },
          ],
          response_format: { type: 'json_object' },
          temperature: 0.3,
        },
        null,
        2
      );

      const gptResponse = JSON.stringify(
        {
          choices: response.choices,
          usage: 'usage' in response ? response.usage : undefined,
          model: response.model,
          id: response.id,
          created: response.created,
          object: response.object,
        },
        null,
        2
      );

      // Update product with analysis
      await this.batchProductService.updateProductWithAnalysis(
        productId,
        analysisResult,
        gptRequest,
        gptResponse
      );

      logger.debug(`✅ Product ${productId} analyzed successfully`);
    } catch (error) {
      logServerError(`❌ Error analyzing product ${productId}:`, error);

      // Log detailed error information for JSON validation failures
      if (
        error instanceof Error &&
        (error.message.includes('json_validate_failed') ||
          error.message.includes('Failed to validate JSON'))
      ) {
        logger.error(
          `🔍 JSON Validation Error Details for product ${productId}:`
        );
        logger.error(`   Error message: ${error.message}`);

        // Try to extract failed_generation from error if available
        const errorObj = error as any;
        if (errorObj.error?.error?.failed_generation) {
          logger.error(
            `   Failed generation: ${errorObj.error.error.failed_generation.substring(0, 500)}`
          );
        } else if (errorObj.error?.failed_generation) {
          logger.error(
            `   Failed generation: ${errorObj.error.failed_generation.substring(0, 500)}`
          );
        } else {
          logger.error(
            `   ⚠️ No failed_generation field in error - cannot see what model returned`
          );
        }

        // Log input context for debugging
        logger.error(
          `   Input context: ${messageIds.length} messages, ${imageUrls.length} images, text length: ${textContents.length}`
        );
      }

      throw error;
    }
  }

  /**
   * Upload images to S3 and update product
   */
  private async uploadImagesToS3(
    productId: string,
    messageIds: string[]
  ): Promise<void> {
    // Each product gets its own images - no duplicate checking needed
    const messages = await this.prisma.whatsAppMessage.findMany({
      where: { id: { in: messageIds } },
      orderBy: { createdAt: 'asc' },
    });

    const imageMessages = messages.filter(
      (m: any) => m.type === 'imageMessage' && m.mediaUrl
    );

    if (imageMessages.length === 0) {
      logger.debug(`⚠️ No images found for product ${productId}`);
      return;
    }

    try {
      const uploadedImages = [];

      for (let i = 0; i < imageMessages.length; i++) {
        const message = imageMessages[i];
        const imageUrl = message.mediaUrl!;

        try {
          // Download image from original URL with retry mechanism
          const response = await withRetry(
            async () => {
              const controller = new AbortController();
              const timeoutId = setTimeout(() => controller.abort(), 30000); // 30 second timeout

              try {
                const response = await fetch(imageUrl, {
                  signal: controller.signal,
                  headers: {
                    'User-Agent': 'Mozilla/5.0 (compatible; MarinaObuvBot/1.0)',
                  },
                });

                clearTimeout(timeoutId);
                return response;
              } catch (error) {
                clearTimeout(timeoutId);
                throw error;
              }
            },
            {
              maxRetries: 3,
              baseDelayMs: 2000,
              maxDelayMs: 15000,
              timeoutMs: 30000,
              shouldRetry: (error: unknown) => {
                // Retry on network errors, timeouts, and 5xx errors
                if ((error as any)?.name === 'AbortError') return true;
                if ((error as any)?.message?.includes('timeout')) return true;
                if ((error as any)?.message?.includes('network')) return true;
                if ((error as any)?.message?.includes('ECONNRESET'))
                  return true;
                if ((error as any)?.message?.includes('ENOTFOUND')) return true;
                if ((error as any)?.message?.includes('fetch')) return true;
                return false;
              },
            }
          );

          if (!response.ok) {
            logger.debug(
              `⚠️ Failed to download image ${i + 1}: ${response.statusText}`
            );
            continue;
          }

          const imageBuffer = Buffer.from(await response.arrayBuffer());
          const contentType =
            response.headers.get('content-type') || 'image/jpeg';

          // Generate S3 key with timestamp to avoid conflicts
          const ext = contentType.split('/')[1] || 'jpg';
          const timestamp = Date.now();
          const s3Key = `products/${productId}/${timestamp}-${Math.random().toString(36).substring(2)}.${ext}`;

          // Upload to S3 with retry mechanism
          const uploadSuccess = await withRetry(
            async () => {
              return await uploadImage(s3Key, imageBuffer, contentType);
            },
            {
              maxRetries: 3,
              baseDelayMs: 1000,
              maxDelayMs: 10000,
              timeoutMs: 60000,
              shouldRetry: (error: unknown) => {
                // Retry on network errors, timeouts, and 5xx errors
                if ((error as any)?.name === 'AbortError') return true;
                if ((error as any)?.message?.includes('timeout')) return true;
                if ((error as any)?.message?.includes('network')) return true;
                if ((error as any)?.message?.includes('ECONNRESET'))
                  return true;
                if ((error as any)?.message?.includes('ENOTFOUND')) return true;
                return false;
              },
            }
          );

          if (uploadSuccess) {
            const publicUrl = getPublicUrl(s3Key);
            uploadedImages.push({
              url: publicUrl,
              key: s3Key,
              alt: `Product image ${i + 1}`,
              sort: i,
              isPrimary: i === 0,
              messageId: message.id,
            });
            // Persist S3 key on the message so source-messages API can serve stable URLs
            await this.prisma.whatsAppMessage.update({
              where: { id: message.id },
              data: { mediaS3Key: s3Key },
            });
          } else {
            logger.error(`❌ Failed to upload image ${i + 1} to S3`);
          }
        } catch (error) {
          logServerError(`❌ Error uploading image ${i + 1}:`, error);
          // Continue with next image instead of failing completely
          continue;
        }
      }

      // Update product with uploaded images
      if (uploadedImages.length > 0) {
        // Check if product exists before creating images
        const product = await this.prisma.product.findUnique({
          where: { id: productId },
          select: { id: true },
        });

        if (!product) {
          logger.debug(
            `⚠️ Product ${productId} not found, skipping image creation`
          );
          return;
        }

        await this.prisma.productImage.createMany({
          data: uploadedImages.map(img => ({
            productId,
            url: img.url,
            key: img.key,
            alt: img.alt,
            sort: img.sort,
            isPrimary: img.isPrimary,
          })),
        });

        logger.debug(
          `✅ Created ${uploadedImages.length} product images for product ${productId}`
        );
      } else {
        logger.debug(
          `⚠️ No images were successfully uploaded for product ${productId}`
        );
      }
    } catch (error) {
      logServerError(
        `❌ Error uploading images for product ${productId}:`,
        error
      );
      // Don't throw error - continue processing even if image upload fails
      logger.debug(`⚠️ Continuing processing despite image upload failure`);
    }
  }

  /**
   * Analyze images for comprehensive product information using Groq vision models
   */
  private async detectColorsWithGroq(
    productId: string,
    messageIds: string[]
  ): Promise<void> {
    const messages = await this.prisma.whatsAppMessage.findMany({
      where: { id: { in: messageIds } },
      orderBy: { createdAt: 'asc' },
    });

    const imageUrls = messages
      .filter((m: any) => m.type === 'imageMessage' && m.mediaUrl)
      .map((m: any) => m.mediaUrl!);

    // Extract text content from messages for context
    const textContent = messages
      .map((m: any) => m.text)
      .filter(Boolean)
      .join('\n\n');

    if (imageUrls.length === 0) {
      logger.debug(`⚠️ No images found for product ${productId}`);
      return;
    }

    const productForMulticolor = await this.prisma.product.findUnique({
      where: { id: productId },
      select: { agLabels: true },
    });
    const waMulticolorPack = readWaMulticolorPackFromAgLabels(
      productForMulticolor?.agLabels
    );
    if (waMulticolorPack) {
      logger.debug(
        `🎨 Multicolor pack (text analysis): running full image analysis for ${productId}; per-image colors will be unified to разноцветный (same card as non-multicolor for name/description/category)`
      );
    }

    try {
      const analysisResults = [];

      // Process each image with Groq vision (name, description, category inputs, etc.).
      // Multicolor: vision output still used for everything except the final stored color (overridden below).
      for (let i = 0; i < imageUrls.length; i++) {
        const imageUrl = imageUrls[i];
        logger.debug(
          `🎨 Analyzing image ${i + 1}/${imageUrls.length} for product ${productId}`
        );

        try {
          // Use Groq API wrapper with retry and circuit breaker for 503 errors
          const groq = await this.initializeGroq();
          const response = await groqChatCompletion(
            groq,
            {
              model: getVisionModel(),
              messages: [
                {
                  role: 'system',
                  content: IMAGE_ANALYSIS_SYSTEM_PROMPT,
                },
                {
                  role: 'user',
                  content: [
                    {
                      type: 'text',
                      text: IMAGE_ANALYSIS_USER_PROMPT(imageUrl, textContent),
                    },
                    {
                      type: 'image_url',
                      image_url: { url: imageUrl },
                    },
                  ],
                },
              ],
              response_format: { type: 'json_object' },
              temperature: 0.5,
              max_tokens: 700,
            },
            `image-analysis-${productId}-${i}`,
            {
              maxRetries: 5,
              baseDelayMs: 2000, // Start with 2s for 503 "over capacity" errors
              maxDelayMs: 60000, // Max 60s delay (as Groq suggests exponential backoff)
              timeoutMs: 120000, // 2 minute timeout
            }
          );

          // Log token usage (response is ChatCompletion, not Stream)
          if ('usage' in response && response.usage) {
            getTokenLogger().log(
              'image-analysis',
              getVisionModel(),
              response.usage,
              {
                productId,
                imageIndex: i + 1,
                totalImages: imageUrls.length,
                hasTextContent: !!textContent,
              }
            );
          }

          // Type guard: ensure it's ChatCompletion, not Stream
          if (!('choices' in response)) {
            throw new Error('Unexpected response type from Groq API');
          }

          const analysisResult = JSON.parse(
            response.choices[0].message.content || '{}'
          );

          // Add the image URL and original index to the result for mapping
          analysisResult.imageUrl = imageUrl;
          analysisResult.originalImageIndex = i; // Store original index for proper mapping
          analysisResults.push(analysisResult);

          logger.debug(
            `✅ Image ${i + 1} analyzed: ${analysisResult.name || 'No name'} - Color: ${analysisResult.color || 'null'}`
          );
        } catch (imageError: any) {
          const errorMessage =
            imageError instanceof Error
              ? imageError.message
              : JSON.stringify(imageError);
          const is404Error =
            errorMessage.includes('404') ||
            errorMessage.includes('failed to retrieve media') ||
            (imageError?.error?.error?.message?.includes('404') &&
              imageError?.error?.error?.message?.includes('retrieve media'));

          // Check if it's a 503 "over capacity" error that exhausted retries
          const is503Error =
            errorMessage.includes('503') ||
            errorMessage.includes('over capacity') ||
            imageError?.error?.error?.message?.includes('over capacity');

          if (is503Error) {
            logger.error(
              `❌ Error analyzing image ${i + 1}: Groq API over capacity (503) - all retries exhausted. Will skip this image.`
            );
          } else {
            logError(`❌ Error analyzing image ${i + 1}:`, errorMessage);
          }
          // Continue with next image even if this one fails
          // Note: We don't add a result for failed images, so the index mapping will be preserved
        }
      }

      // Perform category analysis based on all image analysis results
      let selectedCategoryId: string | null = null;
      if (analysisResults.length > 0) {
        try {
          logger.debug(
            `📂 Analyzing category for product ${productId} based on ${analysisResults.length} images`
          );

          const categoryTree = await getCategoryTree();
          // Use only leaf categories to reduce token usage (we only need to select from final categories anyway)
          const leafCategories = getLeafCategories(categoryTree);
          const categoryTreeJson = JSON.stringify(leafCategories, null, 2);

          // Use Groq API wrapper with retry and circuit breaker
          const groq = await this.initializeGroq();
          const categoryResponse = await groqChatCompletion(
            groq,
            {
              model: getTextModel(),
              messages: [
                {
                  role: 'system',
                  content: CATEGORY_ANALYSIS_SYSTEM_PROMPT,
                },
                {
                  role: 'user',
                  content: CATEGORY_ANALYSIS_USER_PROMPT(
                    analysisResults,
                    categoryTreeJson,
                    textContent
                  ),
                },
              ],
              response_format: { type: 'json_object' },
              temperature: 0.5,
              max_tokens: 300,
            },
            `category-analysis-${productId}`,
            {
              maxRetries: 5,
              baseDelayMs: 2000,
              maxDelayMs: 60000,
              timeoutMs: 120000,
            }
          );

          // Log token usage (response is ChatCompletion, not Stream)
          if ('usage' in categoryResponse && categoryResponse.usage) {
            getTokenLogger().log(
              'category-analysis',
              getTextModel(),
              categoryResponse.usage,
              {
                productId,
                imageCount: analysisResults.length,
                categoryTreeSize: categoryTreeJson.length,
              }
            );
          }

          // Type guard: ensure it's ChatCompletion, not Stream
          if (!('choices' in categoryResponse)) {
            throw new Error('Unexpected response type from Groq API');
          }

          const categoryResult = JSON.parse(
            categoryResponse.choices[0].message.content || '{}'
          );

          if (categoryResult.categoryId) {
            // Validate that the returned categoryId is actually in the leaf categories list
            const isValidLeafCategory = leafCategories.some(
              cat => cat.id === categoryResult.categoryId
            );

            if (isValidLeafCategory) {
              // Double-check that it's actually a leaf category (no children)
              const category = await this.prisma.category.findUnique({
                where: { id: categoryResult.categoryId, isActive: true },
                include: { children: { where: { isActive: true } } },
              });

              if (category && category.children.length === 0) {
                selectedCategoryId = categoryResult.categoryId;
                logger.debug(
                  `✅ Category selected: ${category.name} (${categoryResult.categoryId}) - confidence: ${categoryResult.confidence || 'N/A'}`
                );
              } else {
                logger.warn(
                  `⚠️ Category ${categoryResult.categoryId} is not a leaf category (has ${category?.children.length || 0} children), rejecting`
                );
                // Don't set selectedCategoryId - will fall back to determineCategoryFromName
              }
            } else {
              logger.warn(
                `⚠️ Category ID ${categoryResult.categoryId} from AI is not in the leaf categories list, rejecting`
              );
              // Don't set selectedCategoryId - will fall back to determineCategoryFromName
            }
          } else {
            logger.debug(
              `⚠️ Category analysis did not return categoryId, will use default`
            );
          }
        } catch (categoryError) {
          logServerError(
            `❌ Error in category analysis for product ${productId}`,
            categoryError
          );
          // Continue without category - will use default
        }
      }

      // Add categoryId to all analysis results for compatibility
      if (selectedCategoryId) {
        analysisResults.forEach(result => {
          result.categoryId = selectedCategoryId;
        });
      }

      // Extract proper color mappings from analysis results
      let colorMappings =
        this.colorMappingService.extractColorMappingsFromAnalysis(
          analysisResults
        );

      if (waMulticolorPack && analysisResults.length > 0) {
        const mc = normalizeToStandardColor('разноцветный') ?? 'разноцветный';
        colorMappings = colorMappings.map(m => ({
          ...m,
          color: mc,
        }));
        logger.debug(
          `🎨 Multicolor pack — overriding vision colors with "${mc}" for all mapped images`
        );
      }

      logger.debug(
        { colorMappings },
        `🎨 Extracted color mappings for product ${productId}`
      );

      // Check if product exists before updating colors
      const product = await this.prisma.product.findUnique({
        where: { id: productId },
        select: { id: true },
      });

      if (!product) {
        logger.debug(
          `⚠️ Product ${productId} not found, skipping color mapping`
        );
        return;
      }

      await this.colorMappingService.updateProductImagesWithColorMapping(
        productId,
        colorMappings
      );

      if (waMulticolorPack) {
        const mc = normalizeToStandardColor('разноцветный') ?? 'разноцветный';
        const updated = await this.prisma.productImage.updateMany({
          where: { productId },
          data: { color: mc },
        });
        logger.debug(
          `🎨 Multicolor pack: ensured all ${updated.count} images "${mc}" (single product card)`
        );
      }

      // Update product with comprehensive image analysis results (including category validation)
      await this.batchProductService.updateProductWithImageAnalysis(
        productId,
        analysisResults
      );

      // Merge name/description/gender/season from image analysis if missing from first analysis
      await this.mergeGenderSeasonFromImageAnalysis(productId, analysisResults);

      logger.debug(
        `✅ Image analysis completed for product ${productId}: ${analysisResults.length} images processed`
      );
    } catch (error) {
      logServerError(
        `❌ Error analyzing images for product ${productId}:`,
        error
      );
      throw error;
    }
  }

  /**
   * Merge name/description/gender/season from image analysis if missing from first analysis
   */
  private async mergeGenderSeasonFromImageAnalysis(
    productId: string,
    imageAnalysisResults: any[]
  ): Promise<void> {
    try {
      // Get current product data
      const product = await this.prisma.product.findUnique({
        where: { id: productId },
        select: {
          name: true,
          description: true,
          gender: true,
          season: true,
          agLabels: true,
        },
      });

      if (!product) {
        logger.debug(
          `❌ Product ${productId} not found for name/gender/season merge`
        );
        return;
      }

      // Check if we need to merge name/description/gender/season
      const needsName =
        !product.name ||
        product.name.trim() === '' ||
        product.name === 'Untitled Product';
      const needsDescription =
        !product.description || product.description.trim() === '';
      const needsGender = !product.gender || product.gender === null;
      const needsSeason = !product.season || product.season === null;

      if (!needsName && !needsDescription && !needsGender && !needsSeason) {
        logger.debug(
          `✅ Product ${productId} already has name, description, gender and season, no merge needed`
        );
        return;
      }

      // Get the most confident image analysis result
      const bestResult = imageAnalysisResults[0]; // Use first result as most confident

      if (!bestResult) {
        logger.debug(
          `⚠️ No image analysis results available for gender/season merge`
        );
        return;
      }

      const updateData: any = {};

      // Merge name if missing
      if (needsName && bestResult.name) {
        updateData.name = bestResult.name;
      }

      // Merge description if missing
      if (needsDescription && bestResult.description) {
        updateData.description = ensureMulticolorPackDescription(
          bestResult.description,
          readWaMulticolorPackFromAgLabels(product.agLabels)
        );
      }

      // Merge gender if missing
      if (needsGender && bestResult.gender) {
        updateData.gender = bestResult.gender;
      }

      // Merge season if missing
      if (needsSeason && bestResult.season) {
        updateData.season = bestResult.season;
      }

      // Update product if we have data to merge
      if (Object.keys(updateData).length > 0) {
        await this.prisma.product.update({
          where: { id: productId },
          data: updateData,
        });

        // Merged name/description/gender/season from image analysis
      }
    } catch (error) {
      logServerError(
        `❌ Error merging name/description/gender/season from image analysis for product ${productId}:`,
        error
      );
      // Don't throw error - this is not critical
    }
  }
}
