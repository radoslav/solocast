package io.github.radoslav.solocast

import android.content.Intent
import android.util.Log
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import org.junit.Test

class CastDriveTest {
    @Test
    fun driveCast() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val device = UiDevice.getInstance(instrumentation)
        val context = instrumentation.targetContext
        val intent = context.packageManager.getLaunchIntentForPackage(context.packageName)
        intent?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        context.startActivity(intent)
        device.wait(Until.hasObject(By.text("Agree and cast")), 8_000)
        val cast = device.findObject(By.text("Agree and cast"))
        Log.i(TAG, "cast button ${cast != null}")
        cast?.click()
        device.wait(Until.hasObject(By.clickable(true)), 3_000)
        logVisible(device)
        val consent = listOf("Start now", "Start", "Rozpocznij", "Rozpocznij teraz", "Allow", "Zezwól", "OK")
            .firstNotNullOfOrNull { label -> device.findObject(By.text(label)) }
        Log.i(TAG, "consent ${consent?.text}")
        consent?.click()
        Thread.sleep(18_000)
        logVisible(device)
    }

    private fun logVisible(device: UiDevice) {
        val labels = device.findObjects(By.clickable(true)).map { it.text }.filter { it.isNotBlank() }
        Log.i(TAG, "visible ${labels.joinToString(" | ")}")
    }

    private companion object {
        const val TAG = "SoloCastDrive"
    }
}
