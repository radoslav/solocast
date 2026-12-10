package io.github.radoslav.solocast

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.projection.MediaProjection
import android.util.Log

object PlaybackCapture {
    const val SAMPLE_RATE = 48000
    const val FRAME_BYTES = 3840

    fun bufferBytes(codec: String, minBuffer: Int, frameBytes: Int = FRAME_BYTES): Int {
        val floor = if (codec == "opus") frameBytes * 2 else FRAME_BYTES * 8
        return if (minBuffer > 0) maxOf(minBuffer, floor) else floor
    }

    fun open(context: Context, projection: MediaProjection, codec: String, frameBytes: Int = FRAME_BYTES): AudioRecord {
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            throw SecurityException("RECORD_AUDIO")
        }
        val capture =
            AudioPlaybackCaptureConfiguration.Builder(projection)
                .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                .addMatchingUsage(AudioAttributes.USAGE_GAME)
                .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                .build()
        val format =
            AudioFormat.Builder()
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(SAMPLE_RATE)
                .setChannelMask(AudioFormat.CHANNEL_IN_STEREO)
                .build()
        val min =
            AudioRecord.getMinBufferSize(
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_STEREO,
                AudioFormat.ENCODING_PCM_16BIT,
            )
        val bytes = bufferBytes(codec, min, frameBytes)
        Log.i("SoloCast", "capture buffer $bytes codec=$codec")
        return AudioRecord.Builder()
            .setAudioFormat(format)
            .setBufferSizeInBytes(bytes)
            .setAudioPlaybackCaptureConfig(capture)
            .build()
    }
}
