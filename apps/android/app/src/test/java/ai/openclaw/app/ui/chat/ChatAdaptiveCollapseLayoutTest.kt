package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.ui.design.ClawDesignTheme
import ai.openclaw.app.ui.design.ClawTheme
import android.graphics.Bitmap
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File

/** The threshold follows the chat list's own viewport, not the window or a fixed line count. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], qualifiers = "w412dp-h915dp-xxhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ChatAdaptiveCollapseLayoutTest {
  @get:Rule
  val composeRule = createComposeRule()

  @Test
  fun transcriptThatFitsTheChatAreaShowsWholeWithoutExpander() {
    render(name = "adaptive-fits", chatAreaDp = 760)
    assertFalse(composeRule.onAllNodes(hasText("View all") and hasClickAction()).fetchSemanticsNodes().isNotEmpty())
    assertTrue(composeRule.onAllNodes(hasText(TRANSCRIPT.takeLast(20), substring = true), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty())
  }

  @Test
  fun transcriptTallerThanTheChatAreaShareCollapsesAndExpands() {
    // Same window, smaller allocated chat area (e.g. keyboard open or tabletop pane).
    render(name = "adaptive-collapses", chatAreaDp = 360)
    val viewAll = composeRule.onNode(hasText("View all") and hasClickAction())
    viewAll.assertExists()
    val click = checkNotNull(viewAll.fetchSemanticsNode().config[SemanticsActions.OnClick].action)
    composeRule.runOnUiThread { assertTrue(click()) }
    composeRule.waitForIdle()
    assertTrue(composeRule.onAllNodes(hasText("Close"), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty())
  }

  private fun render(
    name: String,
    chatAreaDp: Int,
  ) {
    composeRule.setContent {
      ClawDesignTheme(dark = false) {
        val listState = rememberLazyListState()
        val scope = rememberCoroutineScope()
        val navigation = remember(listState) { ChatReaderNavigation(scope, listState) }
        CompositionLocalProvider(LocalChatReaderNavigation provides navigation) {
          LazyColumn(
            state = listState,
            modifier =
              Modifier
                .testTag(ROOT)
                .fillMaxWidth()
                .height(chatAreaDp.dp)
                .background(ClawTheme.colors.canvas)
                .padding(12.dp),
          ) {
            item {
              ChatBubble(
                messageId = "adaptive",
                entryId = null,
                role = "user",
                live = false,
                content = listOf(ChatMessageContent(type = "text", text = "**[Transcription]**\n> $TRANSCRIPT"), voice()),
                timestampMs = null,
                onReplyMessage = {},
                sessionActionsEnabled = false,
                onRewindMessage = {},
                onForkMessage = {},
                speechState = null,
                onToggleListen = { _, _ -> },
                inlineMediaPlaybackBlocked = false,
                inlineWidgetResolverReady = false,
                resolveInlineWidgetResource = { _, _ -> null },
                loadImageArtifact = { null },
                loadMediaArtifact = { _, _, _ -> null },
              )
            }
          }
        }
      }
    }
    composeRule.waitForIdle()
    val dir = System.getenv("OPENCLAW_PROOF_DIR") ?: return
    File(dir).mkdirs()
    File(dir, "$name.png").outputStream().use {
      check(
        composeRule
          .onNodeWithTag(ROOT)
          .captureToImage()
          .asAndroidBitmap()
          .compress(Bitmap.CompressFormat.PNG, 100, it),
      )
    }
  }

  private fun voice() = ChatMessageContent(type = "audio", mimeType = "audio/mp4", fileName = "voice-note-b9526ed8-69ef-44d1-ad36-0123456789ab.m4a", durationMs = 76_000)

  private companion object {
    const val ROOT = "adaptive-root"
    val TRANSCRIPT = List(5) { "Приложение Jet из Google Play для самокатов, бронировать по кругу 1, 2, 3, пока не кончатся." }.joinToString(" ") + " Конец."
  }
}
