import java.util.Properties
import java.io.FileInputStream

plugins {
    id("com.android.application")
    id("kotlin-android")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

// Firebase / FCM — skip silently until google-services.json is provided (local or CI secret).
if (file("google-services.json").exists()) {
    apply(plugin = "com.google.gms.google-services")
}

val keystorePropertiesFile = rootProject.file("key.properties")
val keystoreProperties = Properties()
if (keystorePropertiesFile.exists()) {
    keystoreProperties.load(FileInputStream(keystorePropertiesFile))
}

android {
    namespace = "cd.mova.mova"
    // Play requires target API 36+ for updates as of 2026-08-31.
    compileSdk = maxOf(36, flutter.compileSdkVersion)
    // NDK r28 emits 16 KB-aligned ELF by default (Play requirement for targetSdk 35+).
    ndkVersion = "28.0.13004108"

    compileOptions {
        isCoreLibraryDesugaringEnabled = true
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }

    kotlinOptions {
        jvmTarget = JavaVersion.VERSION_11.toString()
    }

    flavorDimensions += "app"
    productFlavors {
        create("passenger") {
            dimension = "app"
            applicationIdSuffix = ".passenger"
            // Return from the Compte AfriSoft: lib/core/auth/compte_afrisoft.dart
            manifestPlaceholders["afrisoftScheme"] = "cd.senga.passenger"
            resValue("string", "app_name", "Senga")
        }
        create("driver") {
            dimension = "app"
            applicationIdSuffix = ".driver"
            manifestPlaceholders["afrisoftScheme"] = "cd.senga.driver"
            // Play listing / launcher — never "Internal" / "Interne" (that's the Play track).
            resValue("string", "app_name", "SENGA Driver")
        }
    }

    // Google Sign-In: register SHA-1 (upload + debug) in Google Cloud OAuth
    // Android clients for cd.mova.mova.passenger and cd.mova.mova.driver.
    // Web client ID → GOOGLE_CLIENT_ID (auth-service) and
    // --dart-define=GOOGLE_SERVER_CLIENT_ID (this app). Do not commit secrets.
    defaultConfig {
        applicationId = "cd.mova.mova"
        // Play automatic protection requires minSdk ≥ 24.
        minSdk = maxOf(24, flutter.minSdkVersion)
        targetSdk = maxOf(36, flutter.targetSdkVersion)
        versionCode = flutter.versionCode
        versionName = flutter.versionName
        // Fallback if Dart `serverClientId` is unset — must be the Web OAuth client.
        resValue(
            "string",
            "default_web_client_id",
            "58917716638-rbgibno8pdvlud8dd00pdfjdv3q1dh4k.apps.googleusercontent.com",
        )
    }

    signingConfigs {
        create("release") {
            if (keystorePropertiesFile.exists()) {
                keyAlias = keystoreProperties["keyAlias"] as String
                keyPassword = keystoreProperties["keyPassword"] as String
                // Paths in key.properties are relative to this module (mobile/android/app/)
                storeFile = file(keystoreProperties["storeFile"] as String)
                storePassword = keystoreProperties["storePassword"] as String
                require(storeFile!!.exists()) {
                    "Keystore not found at ${storeFile!!.absolutePath}. " +
                        "Check storeFile in key.properties (relative to mobile/android/app/)."
                }
            }
        }
    }

    buildTypes {
        release {
            signingConfig = if (keystorePropertiesFile.exists()) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
        }
    }
}

flutter {
    source = "../.."
}

dependencies {
    coreLibraryDesugaring("com.android.tools:desugar_jdk_libs:2.1.4")
    // Même BOM que firebase_messaging : RemoteMessage n’est pas exporté vers :app.
    implementation(platform("com.google.firebase:firebase-bom:33.13.0"))
    implementation("com.google.firebase:firebase-messaging")
    // Play install referrer: referral code carried by the invitation link.
    implementation("com.android.installreferrer:installreferrer:2.2")
}
